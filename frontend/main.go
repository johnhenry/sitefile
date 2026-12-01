// The sitefile BuildKit frontend (johnhenry/sitefile#343).
//
// BuildKit starts this program in the frontend image when a build file's first line is
// `# syntax=<this image>`. It speaks BuildKit's gateway protocol and returns a build that runs
// `sitefile build` on the context in one step (the coarse first version: BuildKit sees one step,
// sitefile's own cache does the incremental work), then puts the files into an image: on the
// recipe's BASE when it names one, else on nothing, under the recipe's AT root (default /srv/www).
//
// The same binary is the step itself: `sitefile-frontend step` runs the sitefile CLI that sits
// next to it in the image, so the image needs no shell.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path"
	"sort"
	"strings"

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
	rootLabel   = "dev.sitefile.root"
	stepEnv     = "SITEFILE_FRONTEND_STEP"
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

// step is what the build step is asked to do (JSON in $SITEFILE_FRONTEND_STEP).
type step struct {
	Recipe string   `json:"recipe"`
	Args   []string `json:"args"`
	// "files": the exported tree as plain files in /out/files (for an image).
	// "export": the recipe's own EXPORT format in /out/export (for --output type=local).
	Output string `json:"output"`
}

// exportAs is the `exportAs` object of `sitefile validate --json`.
type exportAs struct {
	Format string `json:"format"`
	Base   string `json:"base"`
	Root   string `json:"root"`
}

// The file name an export of each format gets under /out/export.
var exportNames = map[string]string{
	"directory": "site", "zip": "site.zip", "tar": "site.tar", "tgz": "site.tar.gz", "wbn": "site.wbn",
	"oci": "site.oci.tar", "car": "site.car", "html": "site.html", "mhtml": "site.mhtml", "warc": "site.warc",
	"swbn": "site.swbn", "wacz": "site.wacz", "epub": "site.epub",
}

// runStep runs inside the build step: validate (the plan, for the frontend) and build.
func runStep() error {
	var s step
	if err := json.Unmarshal([]byte(os.Getenv(stepEnv)), &s); err != nil {
		return fmt.Errorf("%s: %w", stepEnv, err)
	}
	sitefile := func(stdout *os.File, args ...string) error {
		cmd := exec.Command("/usr/local/bin/sitefile", args...)
		cmd.Stdout, cmd.Stderr = stdout, os.Stderr
		return cmd.Run()
	}
	common := append([]string{"/context", "-f", s.Recipe}, s.Args...)
	plan, err := os.Create("/out/plan.json")
	if err != nil {
		return err
	}
	// The plan's own warnings are printed again by the build: keep this run quiet.
	quiet := exec.Command("/usr/local/bin/sitefile", append([]string{"validate"}, append(common, "--json")...)...)
	quiet.Stdout = plan
	var problems strings.Builder
	quiet.Stderr = &problems
	if err := quiet.Run(); err != nil {
		fmt.Fprint(os.Stderr, problems.String())
		return fmt.Errorf("sitefile validate failed")
	}
	if err := plan.Close(); err != nil {
		return err
	}
	if s.Output == "export" {
		raw, err := os.ReadFile("/out/plan.json")
		if err != nil {
			return err
		}
		var p struct {
			ExportAs exportAs `json:"exportAs"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		name, ok := exportNames[p.ExportAs.Format]
		if !ok {
			return fmt.Errorf("unknown export format %q", p.ExportAs.Format)
		}
		if err := os.MkdirAll("/out/export", 0o755); err != nil {
			return err
		}
		if err := sitefile(os.Stdout, append([]string{"build"}, append(common, "--format", p.ExportAs.Format, "-o", "/out/export/"+name)...)...); err != nil {
			return fmt.Errorf("sitefile build failed")
		}
		return nil
	}
	if err := sitefile(os.Stdout, append([]string{"build"}, append(common, "--format", "directory", "-o", "/out/files")...)...); err != nil {
		return fmt.Errorf("sitefile build failed")
	}
	return nil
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

// stepFor turns the build's options into the step: recipe ARGs, and what the reserved build
// arguments grant. Nothing is granted by default, and a recipe cannot grant itself anything:
// build arguments come from the command line only.
func stepFor(opts map[string]string) (step, bool, error) {
	filename := opts["filename"]
	if filename == "" {
		filename = "Dockerfile"
	}
	s := step{Recipe: path.Join("/recipe", filename), Output: "files"}
	network := false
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
			network = v == "1" || v == "true"
		case name == reserved+"ALLOW_HOSTS":
			s.Args = append(s.Args, "--allow-hosts", v)
		case name == reserved+"ALLOW_PLUGIN":
			for _, p := range list(v) {
				s.Args = append(s.Args, "--allow-plugin", p)
			}
		case name == reserved+"ALLOW_EXEC":
			for _, p := range list(v) {
				s.Args = append(s.Args, "--allow-exec", p)
			}
		case name == reserved+"OUTPUT":
			if v != "image" && v != "export" {
				return s, false, fmt.Errorf("%sOUTPUT must be image or export, not %q", reserved, v)
			}
			if v == "export" {
				s.Output = "export"
			}
		case strings.HasPrefix(name, reserved):
			return s, false, fmt.Errorf("unknown build argument %s (the frontend knows %sNETWORK, ALLOW_HOSTS, ALLOW_PLUGIN, ALLOW_EXEC and OUTPUT)", name, reserved)
		case strings.HasPrefix(name, "BUILDKIT_"), name == "SOURCE_DATE_EPOCH":
			// BuildKit's own arguments are not ARGs of the recipe.
		default:
			s.Args = append(s.Args, "--build-arg", name+"="+v)
		}
	}
	if t := opts["target"]; t != "" {
		s.Args = append(s.Args, "--target", t)
	}
	return s, network, nil
}

func build(ctx context.Context, c client.Client) (*client.Result, error) {
	bo := c.BuildOpts()
	opts := bo.Opts
	self := opts["source"]
	if self == "" {
		return nil, fmt.Errorf("the frontend was not told its own image (no `source` option): start it with a `# syntax=<image>` line or BUILDKIT_SYNTAX")
	}
	s, network, err := stepFor(opts)
	if err != nil {
		return nil, err
	}
	conf, err := json.Marshal(s)
	if err != nil {
		return nil, err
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
	filename := strings.TrimPrefix(s.Recipe, "/recipe/")
	src := local(contextName, "the build context")
	recipe := local(recipeName, "the recipe "+filename, llb.FollowPaths([]string{filename}))

	// One step: sitefile, from this image, on the context. No network unless it was asked for.
	// The context mount is writable but thrown away (Sitefile.lock is read, and a new one is not kept).
	net := llb.Network(llb.NetModeNone)
	if network {
		net = llb.Network(llb.NetModeSandbox)
	}
	run := llb.Image(self, llb.WithCustomName("[sitefile] the frontend image "+self)).Run(
		llb.Args([]string{"/usr/local/bin/sitefile-frontend", "step"}),
		llb.AddEnv(stepEnv, string(conf)),
		llb.AddEnv("SITEFILE_HOME", "/var/cache/sitefile"),
		llb.AddEnv("HOME", "/tmp"),
		llb.AddMount("/context", src),
		llb.AddMount("/recipe", recipe, llb.Readonly),
		llb.AddMount("/var/cache/sitefile", llb.Scratch(), llb.AsPersistentCacheDir("sitefile-home", llb.CacheMountShared)),
		llb.AddMount("/tmp", llb.Scratch(), llb.Tmpfs()),
		net,
		llb.WithCustomName("[sitefile] build "+filename),
	)
	out := run.AddMount("/out", llb.Scratch())
	def, err := out.Marshal(ctx)
	if err != nil {
		return nil, err
	}
	built, err := c.Solve(ctx, client.SolveRequest{Definition: def.ToPB()})
	if err != nil {
		return nil, err
	}
	builtRef, err := built.SingleRef()
	if err != nil {
		return nil, err
	}

	if s.Output == "export" {
		// The recipe's own EXPORT, as files for `--output type=local` (an OCI archive is byte for
		// byte what `sitefile build -o site.oci.tar` writes).
		st := llb.Scratch().File(llb.Copy(out, "/export", "/", &llb.CopyInfo{CopyDirContentsOnly: true}), llb.WithCustomName("[sitefile] the export"))
		def, err := st.Marshal(ctx)
		if err != nil {
			return nil, err
		}
		return c.Solve(ctx, client.SolveRequest{Definition: def.ToPB()})
	}

	raw, err := builtRef.ReadFile(ctx, client.ReadRequest{Filename: "/plan.json"})
	if err != nil {
		return nil, err
	}
	var plan struct {
		ExportAs exportAs `json:"exportAs"`
	}
	if err := json.Unmarshal(raw, &plan); err != nil {
		return nil, fmt.Errorf("the plan sitefile printed is not JSON: %w", err)
	}
	root := plan.ExportAs.Root
	if root == "" {
		root = defaultRoot
	}
	// BASE only means something for an image export, as in the CLI.
	base := ""
	if plan.ExportAs.Format == "oci" && plan.ExportAs.Base != "" {
		named, err := reference.ParseNormalizedNamed(plan.ExportAs.Base)
		if err != nil {
			return nil, fmt.Errorf("BASE %s: %w", plan.ExportAs.Base, err)
		}
		base = reference.TagNameOnly(named).String()
	}

	// One image per requested platform: the site files are the same bytes for all of them; only
	// the base differs.
	var targets []ocispecs.Platform
	if v := opts["platform"]; v != "" {
		for _, p := range list(v) {
			parsed, err := platforms.Parse(p)
			if err != nil {
				return nil, fmt.Errorf("--platform %s: %w", p, err)
			}
			targets = append(targets, platforms.Normalize(parsed))
		}
	}
	multi := len(targets) > 1
	if len(targets) == 0 {
		p := platforms.DefaultSpec()
		if len(bo.Workers) > 0 && len(bo.Workers[0].Platforms) > 0 {
			p = bo.Workers[0].Platforms[0]
		}
		targets = []ocispecs.Platform{platforms.Normalize(p)}
	}

	res := client.NewResult()
	var listed exptypes.Platforms
	for _, p := range targets {
		p := p
		st := llb.Scratch()
		img := ocispecs.Image{Platform: ocispecs.Platform{Architecture: p.Architecture, OS: p.OS, Variant: p.Variant}}
		img.RootFS.Type = "layers"
		if base != "" {
			_, _, baseConfig, err := c.ResolveImageConfig(ctx, base, sourceresolver.Opt{ImageOpt: &sourceresolver.ResolveImageOpt{Platform: &p}, LogName: "[sitefile] resolve BASE " + base})
			if err != nil {
				return nil, fmt.Errorf("BASE %s: %w", base, err)
			}
			if err := json.Unmarshal(baseConfig, &img); err != nil {
				return nil, fmt.Errorf("BASE %s: its config is not JSON: %w", base, err)
			}
			st = llb.Image(base, llb.Platform(p), llb.WithCustomName("[sitefile] BASE "+base))
		}
		st = st.File(
			llb.Copy(out, "/files", root, &llb.CopyInfo{CopyDirContentsOnly: true, CreateDestPath: true}),
			llb.WithCustomName("[sitefile] the site's files at "+root),
		)
		if img.Config.Labels == nil {
			img.Config.Labels = map[string]string{}
		}
		img.Config.Labels[rootLabel] = root
		for k, v := range opts {
			if strings.HasPrefix(k, "label:") {
				img.Config.Labels[strings.TrimPrefix(k, "label:")] = v
			}
		}
		config, err := json.Marshal(img)
		if err != nil {
			return nil, err
		}
		def, err := st.Marshal(ctx, llb.Platform(p))
		if err != nil {
			return nil, err
		}
		solved, err := c.Solve(ctx, client.SolveRequest{Definition: def.ToPB()})
		if err != nil {
			return nil, err
		}
		ref, err := solved.SingleRef()
		if err != nil {
			return nil, err
		}
		if !multi {
			res.SetRef(ref)
			res.AddMeta(exptypes.ExporterImageConfigKey, config)
			break
		}
		id := platforms.Format(p)
		res.AddRef(id, ref)
		res.AddMeta(exptypes.ExporterImageConfigKey+"/"+id, config)
		listed.Platforms = append(listed.Platforms, exptypes.Platform{ID: id, Platform: p})
	}
	if multi {
		meta, err := json.Marshal(listed)
		if err != nil {
			return nil, err
		}
		res.AddMeta(exptypes.ExporterPlatformsKey, meta)
	}
	return res, nil
}
