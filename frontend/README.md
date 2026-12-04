# The BuildKit frontend

A frontend image for `docker build`: a recipe whose first line is `# syntax=<this image>` is built by
sitefile inside BuildKit, on a machine that has Docker and nothing else (johnhenry/sitefile#343).

Work in progress; see docs/DOCKER.md once this lands.
