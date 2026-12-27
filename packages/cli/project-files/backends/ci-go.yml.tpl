name: CI
on:
  push: { branches: [main] }
  pull_request:

permissions:
  contents: read

jobs:
  test:
    runs-on: ubuntu-latest
{{services}}    defaults:
      run:
        working-directory: apps/api
    env:
      DATABASE_URL: '{{databaseUrl}}'
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 24, cache: npm, cache-dependency-path: apps/api/package-lock.json }
      - uses: actions/setup-go@v5
        with: { go-version-file: apps/api/go.mod, cache-dependency-path: apps/api/go.sum }
      - run: npm ci
      - run: npm run build
      - run: go vet ./...
      - run: go test ./...
