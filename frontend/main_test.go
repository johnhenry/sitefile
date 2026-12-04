package main

import (
	"reflect"
	"strings"
	"testing"
)

func TestRecipeArgsAndGrants(t *testing.T) {
	o, err := parseOptions(map[string]string{
		"filename":                             "Stockerfile",
		"target":                               "docs",
		"build-arg:TITLE":                      "Hi",
		"build-arg:BUILDKIT_SYNTAX":            "example/frontend",
		"build-arg:HTTP_PROXY":                 "http://proxy:3128",
		"build-arg:SOURCE_DATE_EPOCH":          "1700000000",
		"build-arg:SITEFILE_FRONTEND_NETWORK":  "1",
		"build-arg:SITEFILE_FRONTEND_ALLOW_HOSTS":  "example.com,*.example.org",
		"build-arg:SITEFILE_FRONTEND_ALLOW_PLUGIN": "a, b",
		"build-arg:SITEFILE_FRONTEND_ALLOW_HTTP":   "1",
		"build-arg:SITEFILE_FRONTEND_ALLOW_PRIVATE_NETWORK": "0",
	})
	if err != nil {
		t.Fatal(err)
	}
	if o.filename != "Stockerfile" || !o.network || o.output != "image" || o.epoch != "1700000000" {
		t.Fatalf("unexpected options: %+v", o)
	}
	if want := []string{"--build-arg", "TITLE=Hi", "--target", "docs"}; !reflect.DeepEqual(o.recipeArgs, want) {
		t.Fatalf("recipe args: %q, want %q", o.recipeArgs, want)
	}
	if want := []string{"--allow-hosts", "example.com,*.example.org", "--allow-http", "--allow-plugin", "a", "--allow-plugin", "b"}; !reflect.DeepEqual(o.grants, want) {
		t.Fatalf("grants: %q, want %q", o.grants, want)
	}
}

// Nothing is granted unless the build asks: no network, no plugin, no host.
func TestNothingIsGrantedByDefault(t *testing.T) {
	o, err := parseOptions(map[string]string{"build-arg:X": "1"})
	if err != nil {
		t.Fatal(err)
	}
	if o.network || len(o.grants) != 0 || o.filename != "Dockerfile" {
		t.Fatalf("unexpected options: %+v", o)
	}
}

func TestBadReservedArguments(t *testing.T) {
	for args, want := range map[string]string{
		"SITEFILE_FRONTEND_NOPE=1":       "unknown build argument SITEFILE_FRONTEND_NOPE",
		"SITEFILE_FRONTEND_NAME=a/b":     "not a path",
		"SITEFILE_FRONTEND_NAME=..":      "not a path",
		"SITEFILE_FRONTEND_NETWORK=yes":  "must be 1 or 0",
		"SITEFILE_FRONTEND_OUTPUT=zip":   "must be image or export",
		"SITEFILE_FRONTEND_FORMAT=zip":   "needs SITEFILE_FRONTEND_OUTPUT=export",
	} {
		k, v, _ := strings.Cut(args, "=")
		_, err := parseOptions(map[string]string{"build-arg:" + k: v})
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: error %v, want one with %q", args, err, want)
		}
	}
}

func TestSecretIDs(t *testing.T) {
	var p plan
	p.Imports = make([]struct {
		Secrets []struct {
			ID string `json:"id"`
		} `json:"secrets"`
	}, 2)
	p.Imports[0].Secrets = []struct {
		ID string `json:"id"`
	}{{ID: "tok"}, {ID: "b"}}
	p.Imports[1].Secrets = []struct {
		ID string `json:"id"`
	}{{ID: "tok"}}
	p.ExportAs.Key = "signing"
	if got, want := p.secretIDs(), []string{"b", "signing", "tok"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("secret ids: %q, want %q", got, want)
	}
}
