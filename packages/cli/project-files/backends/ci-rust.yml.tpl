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
      DB_CONNECTION: {{connection}}
      DATABASE_URL: '{{databaseUrl}}'
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 24, cache: npm, cache-dependency-path: apps/api/package-lock.json }
      - uses: dtolnay/rust-toolchain@stable
        with: { components: clippy }
      - run: npm ci
      - run: npm run build
      - run: cargo clippy --all-targets -- -D warnings
      - run: cargo test
