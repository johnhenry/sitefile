// The sitefile BuildKit frontend (johnhenry/sitefile#343).
//
// BuildKit starts this program, in the frontend image, when a build file's first line is
// `# syntax=<this image>` (or the build has `--build-arg BUILDKIT_SYNTAX=<this image>`). It speaks
// BuildKit's gateway protocol and returns a build made of two steps that both run the sitefile CLI
// from this same image:
//
//  1. plan:  `sitefile validate --json` (no network, no secrets). The frontend reads the plan to
//     learn the EXPORT's format, BASE and AT, and which secret ids the recipe names.
//  2. build: `sitefile build` on the context. BuildKit sees one step; sitefile's own cache (a
//     BuildKit cache mount) does the incremental work.
//
// The result is an image (the site's files on the recipe's BASE, else on nothing, under its AT
// root), or with SITEFILE_FRONTEND_OUTPUT=export the files the CLI itself writes, for
// `--output type=local`.
//
// The same binary is the step: `sitefile-frontend step` runs the CLI that sits next to it, so the
// image needs no shell.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/containerd/platforms"
	"github.com/distribution/reference"
	"github.com/moby/buildkit/client/llb"
	"github.com/moby/buildkit/client/llb/sourceresolver"
	"github.com/moby/buildkit/exporter/containerimage/exptypes"
	"github.com/moby/buildkit/frontend/gateway/client"
	"github.com/moby/buildkit/frontend/gateway/grpcclient"
	"github.com/moby/buildkit/util/appcontext"
	ocispecs "github.com/opencontainers/image-spec/specs-go/v1"
)

const (
	// Build arguments with this prefix are for the frontend, never ARGs of the recipe.
	reserved = "SITEFILE_FRONTEND_"
	// Where the site's files go in an image without `EXPORT … AT` (the CLI's default).
	defaultRoot = "/srv/www"
	stepEnv     = "SITEFILE_FRONTEND_STEP"
	cli         = "/usr/local/bin/sitefile"
	// The build context is mounted in a directory of this one, under the name the build gives
	// (SITEFILE_FRONTEND_NAME). BuildKit does not tell a frontend the name of the context directory,
	// which is the CLI's image title: without the argument an export's title is "site".
	contextParent = "/context"
	defaultName   = "site"
	self        = "/usr/local/bin/sitefile-frontend"

	labelRoot       = "dev.sitefile.root"
	labelTitle      = "org.opencontainers.image.title"
	labelBaseName   = "org.opencontainers.image.base.name"
	labelBaseDigest = "org.opencontainers.image.base.digest"
	annFiles        = "dev.sitefile.files"
	annSize         = "dev.sitefile.size"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "step" {
		if err := runStep(); err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			os.Exit(1)
		}
		return
	}
	if err := grpcclient.RunFromEnvironment(appcontext.Context(), build); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}

// ---------------------------------------------------------------------------------------- options

// options is what the build's options ask of the frontend.
type options struct {
	filename string
	// Arguments of both steps: --build-arg and --target.
	recipeArgs []string
	// Arguments of the build step only: what the reserved build arguments grant.
	grants  []string
	network bool
	// "image" or "export".
	output string
	// --format of an export (empty: the recipe's own EXPORT format).
	format string
	// SOURCE_DATE_EPOCH, when the build has one.
	epoch string
	// The context directory's name (the image title), when the build gives it.
	name string
}

// Build arguments Docker and BuildKit add on their own (proxy settings from the Docker
// configuration, BUILDKIT_*): they are never ARGs of the recipe.
var ambient = map[string]bool{
	"HTTP_PROXY": true, "HTTPS_PROXY": true, "FTP_PROXY": true, "NO_PROXY": true, "ALL_PROXY": true,
	"http_proxy": true, "https_proxy": true, "ftp_proxy": true, "no_proxy": true, "all_proxy": true,
}

func truthy(name, v string) (bool, error) {
	switch v {
	case "1", "true":
		return true, nil
	case "", "0", "false":
		return false, nil
	}
	return false, fmt.Errorf("%s must be 1 or 0, not %q", name, v)
}

// list splits a comma-separated build argument.
func list(v string) []string {
	var out []string
	for _, p := range strings.Split(v, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// parseOptions turns the build's options into sitefile arguments. Nothing is granted by default,
// and a recipe cannot grant itself anything: build arguments come from the command line only.
func parseOptions(opts map[string]string) (options, error) {
	o := options{filename: opts["filename"], output: "image"}
	if o.filename == "" {
		o.filename = "Dockerfile"
	}
	var names []string
	for k := range opts {
		if strings.HasPrefix(k, "build-arg:") {
			names = append(names, strings.TrimPrefix(k, "build-arg:"))
		}
	}
	sort.Strings(names)
	for _, name := range names {
		v := opts["build-arg:"+name]
		switch {
		case name == reserved+"NETWORK":
			on, err := truthy(name, v)
			if err != nil {
				return o, err
			}
			o.network = on
		case name == reserved+"ALLOW_HTTP", name == reserved+"ALLOW_PRIVATE_NETWORK":
			on, err := truthy(name, v)
			if err != nil {
				return o, err
			}
			if on {
				o.grants = append(o.grants, "--"+strings.ReplaceAll(strings.ToLower(strings.TrimPrefix(name, reserved)), "_", "-"))
			}
		case name == reserved+"ALLOW_HOSTS":
			o.grants = append(o.grants, "--allow-hosts", v)
		case name == reserved+"ALLOW_PLUGIN":
			for _, p := range list(v) {
				o.grants = append(o.grants, "--allow-plugin", p)
			}
		case name == reserved+"OUTPUT":
			if v != "image" && v != "export" {
				return o, fmt.Errorf("%sOUTPUT must be image or export, not %q", reserved, v)
			}
			o.output = v
		case name == reserved+"FORMAT":
			o.format = v
		case name == reserved+"NAME":
			if v == "." || v == ".." || strings.ContainsAny(v, "/\\\x00") {
				return o, fmt.Errorf("%sNAME is the name of the context directory, not a path: %q", reserved, v)
			}
			o.name = v
		case strings.HasPrefix(name, reserved):
			return o, fmt.Errorf("unknown build argument %s (the frontend knows NETWORK, ALLOW_HOSTS, ALLOW_HTTP, ALLOW_PRIVATE_NETWORK, ALLOW_PLUGIN, OUTPUT, FORMAT and NAME after %s)", name, reserved)
		case name == "SOURCE_DATE_EPOCH":
			o.epoch = v
		case strings.HasPrefix(name, "BUILDKIT_"), ambient[name]:
			// Not ARGs of the recipe.
		default:
			o.recipeArgs = append(o.recipeArgs, "--build-arg", name+"="+v)
		}
	}
	if t := opts["target"]; t != "" {
		o.recipeArgs = append(o.recipeArgs, "--target", t)
	}
	if o.format != "" && o.output != "export" {
		return o, fmt.Errorf("%sFORMAT needs %sOUTPUT=export (an image is always built from the files)", reserved, reserved)
	}
	return o, nil
}

// ------------------------------------------------------------------------------------------- step

// step is what a build step is asked to do (JSON in $SITEFILE_FRONTEND_STEP).
type step struct {
	// "plan", "files" (the exported tree as plain files in /out/files, for an image) or "export"
	// (what the CLI writes, in /out/export, for --output type=local).
	Do     string   `json:"do"`
	Recipe string   `json:"recipe"`
	// Where the build context is mounted.
	Context string `json:"context"`
	Args   []string `json:"args,omitempty"`
	// Secret ids the recipe names, in the order of their mounts (/run/secrets/sitefile/<index>).
	Secrets []string `json:"secrets,omitempty"`
	// --format and the file name of an export.
	Format string `json:"format,omitempty"`
	// The mtime given to the files of an image (seconds).
	Epoch int64 `json:"epoch,omitempty"`
}

// meta is what the build step tells the frontend about the files it wrote (/out/meta.json).
type meta struct {
	Files int   `json:"files"`
	Size  int64 `json:"size"`
}

// plan is the part of `sitefile validate --json` the frontend reads.
type plan struct {
	Imports []struct {
		Secrets []struct {
			ID string `json:"id"`
		} `json:"secrets"`
	} `json:"imports"`
	ExportAs struct {
		Format string `json:"format"`
		Base   string `json:"base"`
		Root   string `json:"root"`
		Key    string `json:"key"`
	} `json:"exportAs"`
}

// secretIDs lists the secret ids a plan names, once each, sorted.
func (p plan) secretIDs() []string {
	seen := map[string]bool{}
	for _, i := range p.Imports {
		for _, s := range i.Secrets {
			seen[s.ID] = true
		}
	}
	if p.ExportAs.Key != "" {
		seen[p.ExportAs.Key] = true
	}
	ids := make([]string, 0, len(seen))
	for id := range seen {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

// The file name an export of each format gets in the output (a directory export is the output itself).
var exportNames = map[string]string{
	"zip": "site.zip", "tar": "site.tar", "tgz": "site.tar.gz", "tar.gz": "site.tar.gz", "wbn": "site.wbn",
	"oci": "site.oci.tar", "car": "site.car", "html": "site.html", "mhtml": "site.mhtml", "warc": "site.warc",
	"swbn": "site.swbn", "wacz": "site.wacz", "epub": "site.epub",
}

func secretPath(i int) string { return "/run/secrets/sitefile/" + strconv.Itoa(i) }

// runStep runs inside a build step.
func runStep() error {
	var s step
	if err := json.Unmarshal([]byte(os.Getenv(stepEnv)), &s); err != nil {
		return fmt.Errorf("%s: %w", stepEnv, err)
	}
	sitefile := func(stdout *os.File, args ...string) error {
		cmd := exec.Command(cli, args...)
		cmd.Stdout, cmd.Stderr = stdout, os.Stderr
		if err := cmd.Run(); err != nil {
			if exit, ok := err.(*exec.ExitError); ok {
				// sitefile printed its own error line: keep its exit code, add nothing.
				os.Exit(exit.ExitCode())
			}
			return err
		}
		return nil
	}
	common := append([]string{s.Context, "-f", s.Recipe}, s.Args...)
	if s.Do == "plan" {
		out, err := os.Create("/out/plan.json")
		if err != nil {
			return err
		}
		defer out.Close()
		return sitefile(out, append([]string{"validate"}, append(common, "--json")...)...)
	}
	// Only the secrets the build was given (`docker build --secret id=…`) are passed on; sitefile
	// names any other one the recipe needs in its own error.
	for i, id := range s.Secrets {
		if _, err := os.Stat(secretPath(i)); err == nil {
			common = append(common, "--secret", "id="+id+",src="+secretPath(i))
		}
	}
	if s.Do == "export" {
		dest := "/out/export"
		if s.Format != "directory" {
			name, ok := exportNames[s.Format]
			if !ok {
				return fmt.Errorf("unknown export format %q", s.Format)
			}
			if err := os.MkdirAll(dest, 0o755); err != nil {
				return err
			}
			dest = path.Join(dest, name)
		}
		return sitefile(os.Stdout, append([]string{"build"}, append(common, "--format", s.Format, "-o", dest)...)...)
	}
	if err := sitefile(os.Stdout, append([]string{"build"}, append(common, "--format", "directory", "-o", "/out/files")...)...); err != nil {
		return err
	}
	// One fixed mtime for every file and directory, as in the CLI's own image layer, so the layer
	// BuildKit writes does not change from one build to the next.
	var m meta
	when := time.Unix(s.Epoch, 0)
	err := filepath.WalkDir("/out/files", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.Type().IsRegular() {
			info, err := d.Info()
			if err != nil {
				return err
			}
			m.Files++
			m.Size += info.Size()
		}
		if d.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		return os.Chtimes(p, when, when)
	})
	if err != nil {
		return err
	}
	raw, err := json.Marshal(m)
	if err != nil {
		return err
	}
	return os.WriteFile("/out/meta.json", raw, 0o644)
}

// ------------------------------------------------------------------------------------------ build

func build(ctx context.Context, c client.Client) (*client.Result, error) {
	bo := c.BuildOpts()
	opts := bo.Opts
	image := opts["source"]
	if image == "" {
		return nil, fmt.Errorf("the frontend was not told its own image (no `source` option): start it with a `# syntax=<image>` line or --build-arg BUILDKIT_SYNTAX=<image>")
	}
	if id := opts["requestid"]; id != "" {
		return nil, fmt.Errorf("the sitefile frontend does not answer the %s request (docker build --call / --check)", id)
	}
	if v := opts["context"]; v != "" {
		return nil, fmt.Errorf("the sitefile frontend builds a local directory; a remote context (%s) is not supported", v)
	}
	o, err := parseOptions(opts)
	if err != nil {
		return nil, err
	}
	var epoch int64
	if o.epoch != "" {
		epoch, err = strconv.ParseInt(o.epoch, 10, 64)
		if err != nil || epoch < 0 {
			return nil, fmt.Errorf("SOURCE_DATE_EPOCH must be a number of seconds, not %q", o.epoch)
		}
	}

	contextName, recipeName := "context", "dockerfile"
	if v := opts["contextkey"]; v != "" {
		contextName = v
	}
	if v := opts["dockerfilekey"]; v != "" {
		recipeName = v
	}
	local := func(name, what string, more ...llb.LocalOption) llb.State {
		return llb.Local(name, append([]llb.LocalOption{llb.SessionID(bo.SessionID), llb.SharedKeyHint(name), llb.WithCustomName("[sitefile] load " + what)}, more...)...)
	}
	src := local(contextName, "the build context")
	// The recipe and the lockfile next to it (the CLI looks for Sitefile.lock there).
	recipe := local(recipeName, "the recipe "+o.filename, llb.FollowPaths([]string{o.filename, "Sitefile.lock"}))
	// The steps run this program's own image on the platform this program runs on, whatever
	// platform the build is for: the site's files do not depend on it.
	native := platforms.Normalize(platforms.DefaultSpec())
	tools := llb.Image(image, llb.Platform(native), llb.WithCustomName("[sitefile] the frontend image "+image))

	// run is one step: the CLI, from this image, on the context. The context and recipe mounts
	// are writable but thrown away (Sitefile.lock is read; a new one is not kept).
	run := func(s step, name string, more ...llb.RunOption) (llb.State, error) {
		conf, err := json.Marshal(s)
		if err != nil {
			return llb.State{}, err
		}
		ro := []llb.RunOption{
			llb.Platform(native),
			llb.Args([]string{self, "step"}),
			llb.AddEnv(stepEnv, string(conf)),
			llb.AddEnv("SITEFILE_HOME", "/var/cache/sitefile"),
			llb.AddEnv("HOME", "/tmp"),
			llb.AddMount(s.Context, src),
			llb.AddMount("/recipe", recipe),
			llb.AddMount("/var/cache/sitefile", llb.Scratch(), llb.AsPersistentCacheDir("sitefile-home", llb.CacheMountShared)),
			llb.AddMount("/tmp", llb.Scratch(), llb.Tmpfs()),
			llb.WithCustomName("[sitefile] " + name),
		}
		if o.epoch != "" {
			ro = append(ro, llb.AddEnv("SOURCE_DATE_EPOCH", o.epoch))
		}
		return tools.Run(append(ro, more...)...).AddMount("/out", llb.Scratch()), nil
	}
	solve := func(st llb.State, co ...llb.ConstraintsOpt) (client.Reference, error) {
		def, err := st.Marshal(ctx, co...)
		if err != nil {
			return nil, err
		}
		res, err := c.Solve(ctx, client.SolveRequest{Definition: def.ToPB()})
		if err != nil {
			return nil, err
		}
		return res.SingleRef()
	}
	readJSON := func(ref client.Reference, name string, into any) error {
		raw, err := ref.ReadFile(ctx, client.ReadRequest{Filename: name})
		if err != nil {
			return err
		}
		if err := json.Unmarshal(raw, into); err != nil {
			return fmt.Errorf("%s from the build step is not JSON: %w", name, err)
		}
		return nil
	}

	// Step 1, the plan: never any network, never a secret.
	recipePath := path.Join("/recipe", o.filename)
	contextDir := path.Join(contextParent, defaultName)
	if o.name != "" {
		contextDir = path.Join(contextParent, o.name)
	}
	planned, err := run(step{Do: "plan", Recipe: recipePath, Context: contextDir, Args: o.recipeArgs}, "plan "+o.filename, llb.Network(llb.NetModeNone))
	if err != nil {
		return nil, err
	}
	planRef, err := solve(planned)
	if err != nil {
		return nil, err
	}
	var p plan
	if err := readJSON(planRef, "/plan.json", &p); err != nil {
		return nil, err
	}

	// Step 2, the build: no network unless the build asked for it; a secret only when the recipe
	// names it and the build was given it.
	s := step{Do: "files", Recipe: recipePath, Context: contextDir, Args: append(append([]string{}, o.recipeArgs...), o.grants...), Secrets: p.secretIDs(), Epoch: epoch}
	if o.output == "export" {
		s.Do, s.Format = "export", o.format
		if s.Format == "" {
			s.Format = p.ExportAs.Format
		}
		if v := opts["platform"]; v != "" {
			s.Args = append(s.Args, "--platform", v)
		}
		// docker build --label: the CLI's --label (an image export's config labels).
		var labels []string
		for k, v := range opts {
			if strings.HasPrefix(k, "label:") {
				labels = append(labels, strings.TrimPrefix(k, "label:")+"="+v)
			}
		}
		sort.Strings(labels)
		for _, l := range labels {
			s.Args = append(s.Args, "--label", l)
		}
	}
	more := []llb.RunOption{llb.Network(llb.NetModeNone)}
	if o.network {
		more[0] = llb.Network(llb.NetModeSandbox)
	}
	for i, id := range s.Secrets {
		more = append(more, llb.AddSecret(secretPath(i), llb.SecretID(id), llb.SecretOptional))
	}
	out, err := run(s, "build "+o.filename, more...)
	if err != nil {
		return nil, err
	}

	if o.output == "export" {
		// What the CLI writes, as files for `--output type=local`: an OCI archive is byte for
		// byte the one `sitefile build -o site.oci.tar` writes.
		ref, err := solve(llb.Scratch().File(llb.Copy(out, "/export", "/", &llb.CopyInfo{CopyDirContentsOnly: true}), llb.WithCustomName("[sitefile] the export")))
		if err != nil {
			return nil, err
		}
		res := client.NewResult()
		res.SetRef(ref)
		return res, nil
	}

	outRef, err := solve(out)
	if err != nil {
		return nil, err
	}
	var m meta
	if err := readJSON(outRef, "/meta.json", &m); err != nil {
		return nil, err
	}
	root := p.ExportAs.Root
	if root == "" {
		root = defaultRoot
	}
	// BASE only means something for an image export, as in the CLI.
	base := ""
	if p.ExportAs.Format == "oci" && p.ExportAs.Base != "" {
		named, err := reference.ParseNormalizedNamed(p.ExportAs.Base)
		if err != nil {
			return nil, fmt.Errorf("BASE %s: %w", p.ExportAs.Base, err)
		}
		base = reference.TagNameOnly(named).String()
	}

	// One image per requested platform: the site's files are the same for all of them; only the
	// base differs.
	var targets []ocispecs.Platform
	for _, v := range list(opts["platform"]) {
		parsed, err := platforms.Parse(v)
		if err != nil {
			return nil, fmt.Errorf("--platform %s: %w", v, err)
		}
		targets = append(targets, platforms.Normalize(parsed))
	}
	multi := len(targets) > 1
	if len(targets) == 0 {
		pl := platforms.DefaultSpec()
		if len(bo.Workers) > 0 && len(bo.Workers[0].Platforms) > 0 {
			pl = bo.Workers[0].Platforms[0]
		}
		targets = []ocispecs.Platform{platforms.Normalize(pl)}
	}

	when := time.Unix(epoch, 0).UTC()
	annotations := map[string]string{annFiles: strconv.Itoa(m.Files), annSize: strconv.FormatInt(m.Size, 10)}
	// The CLI's image title (a label and an annotation) is the context directory's name.
	if o.name != "" {
		annotations[labelTitle] = o.name
	}
	res := client.NewResult()
	var listed exptypes.Platforms
	for _, pl := range targets {
		pl := pl
		st := llb.Scratch()
		img := map[string]any{}
		labels := map[string]any{}
		if base != "" {
			_, digest, baseConfig, err := c.ResolveImageConfig(ctx, base, sourceresolver.Opt{ImageOpt: &sourceresolver.ResolveImageOpt{Platform: &pl}, LogName: "[sitefile] resolve BASE " + base})
			if err != nil {
				return nil, fmt.Errorf("BASE %s: %w", base, err)
			}
			// The base's config is kept whole (entrypoint, environment, history, fields this
			// program does not know), as the CLI keeps it.
			if err := json.Unmarshal(baseConfig, &img); err != nil {
				return nil, fmt.Errorf("BASE %s: its config is not JSON: %w", base, err)
			}
			if inner, ok := img["config"].(map[string]any); ok {
				if l, ok := inner["Labels"].(map[string]any); ok {
					labels = l
				}
			}
			labels[labelBaseName] = base
			labels[labelBaseDigest] = digest.String()
			annotations[labelBaseName] = base
			annotations[labelBaseDigest] = digest.String()
			st = llb.Image(base, llb.Platform(pl), llb.WithCustomName("[sitefile] BASE "+base))
		} else {
			img["created"] = when.Format(time.RFC3339)
		}
		if o.epoch != "" {
			img["created"] = when.Format(time.RFC3339)
		}
		img["os"], img["architecture"] = pl.OS, pl.Architecture
		if pl.Variant != "" {
			img["variant"] = pl.Variant
		}
		labels[labelRoot] = root
		if o.name != "" {
			labels[labelTitle] = o.name
		}
		for k, v := range opts {
			if strings.HasPrefix(k, "label:") {
				labels[strings.TrimPrefix(k, "label:")] = v
			}
		}
		inner, _ := img["config"].(map[string]any)
		if inner == nil {
			inner = map[string]any{}
		}
		inner["Labels"] = labels
		img["config"] = inner
		history, _ := img["history"].([]any)
		img["history"] = append(history, map[string]any{"created": when.Format(time.RFC3339), "created_by": "sitefile", "author": "sitefile", "comment": "static site files"})
		// BuildKit fills in the layers' diff_ids.
		img["rootfs"] = map[string]any{"type": "layers"}

		st = st.File(
			llb.Copy(out, "/files", root, &llb.CopyInfo{CopyDirContentsOnly: true, CreateDestPath: true, CreatedTime: &when}),
			llb.WithCustomName("[sitefile] the site's files at "+root),
		)
		config, err := json.Marshal(img)
		if err != nil {
			return nil, err
		}
		ref, err := solve(st, llb.Platform(pl))
		if err != nil {
			return nil, err
		}
		if !multi {
			res.SetRef(ref)
			res.AddMeta(exptypes.ExporterImageConfigKey, config)
			for k, v := range annotations {
				res.AddMeta(exptypes.AnnotationManifestKey(nil, k), []byte(v))
			}
			break
		}
		id := platforms.Format(pl)
		res.AddRef(id, ref)
		res.AddMeta(exptypes.ExporterImageConfigKey+"/"+id, config)
		for k, v := range annotations {
			res.AddMeta(exptypes.AnnotationManifestKey(&pl, k), []byte(v))
		}
		listed.Platforms = append(listed.Platforms, exptypes.Platform{ID: id, Platform: pl})
	}
	if multi {
		raw, err := json.Marshal(listed)
		if err != nil {
			return nil, err
		}
		res.AddMeta(exptypes.ExporterPlatformsKey, raw)
		for k, v := range annotations {
			res.AddMeta(exptypes.AnnotationIndexKey(k), []byte(v))
		}
	}
	return res, nil
}
