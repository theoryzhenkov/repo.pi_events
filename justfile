default:
    @just --list

# Create .env and approve .envrc, after cloning
setup:
    [ -f .env ] || cp .env.example .env
    direnv allow .

install:
    bun install --frozen-lockfile

test *args: install
    bun test {{ args }}

# Everything CI runs
check: install
    nixfmt --check flake.nix
    bun run lint
    bun run typecheck
    bun test
