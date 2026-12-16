#!/usr/bin/env bash
# Runs this worktree's isolated development stack. See WORKTREES.md.
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
env_file=${THROW_WORKTREE_ENV:-"$repo_root/.env.worktree"}
export THROW_UID=${THROW_UID:-$(id -u)}
export THROW_GID=${THROW_GID:-$(id -g)}
# shellcheck source=scripts/worktree-processes.sh
source "$repo_root/scripts/worktree-processes.sh"

if [[ ! -f "$env_file" ]]; then
    "$repo_root/scripts/worktree.sh" init
fi

# The primary checkout's .env holds optional shared settings (API keys and the
# like). Each worktree's generated values take precedence over it.
primary=$(git -C "$repo_root" worktree list --porcelain | sed -n 's/^worktree //p' | head -n 1)
export THROW_PRIMARY_ENV=${THROW_PRIMARY_ENV:-"$primary/.env"}
export THROW_ENV_FILE=$env_file

compose=(
    docker compose
    --project-directory "$repo_root"
    --env-file "$env_file"
    -f "$repo_root/docker-compose.yml"
    -f "$repo_root/docker-compose.dev.yml"
)

env_value() {
    awk -F= -v key="$1" '$1 == key {sub(/^[^=]*=/, ""); print; exit}' "$env_file"
}

app_url() {
    echo "http://$(env_value THROW_PUBLIC_HOST):$(env_value THROW_PORT)"
}

show_url() {
    echo "Throw: $(app_url)"
    echo "  also http://localhost:$(env_value THROW_PORT)"
}

confirm() {
    local answer
    read -r -p "$1 [y/N] " answer
    [[ "$answer" == "y" || "$answer" == "Y" ]]
}

# Keep operations on one stack serial (e2e recreates its app), then claim a
# slot in the host-wide pool that Throw's companion repos share. Waiters queue
# on one gate lock, so the earliest takes the next free slot. Keep the
# descriptors open until the command finishes. Never unlink lock files: a
# waiter could still be locking the original inode.
wait_for_turn() {
    if ! command -v flock >/dev/null; then
        echo "flock not found; running $1 without waiting for other worktrees." >&2
        return
    fi
    local slots setting turn_dir checkout lock slot status
    if [[ -n ${THROW_TEST_SLOTS+x} ]]; then
        slots=$THROW_TEST_SLOTS setting=THROW_TEST_SLOTS
    elif [[ -n ${DEV_TEST_SLOTS+x} ]]; then
        slots=$DEV_TEST_SLOTS setting=DEV_TEST_SLOTS
    else
        setting="The detected slot count"
        slots=$(node -p 'const os = require("node:os"); os.cpus().length >= 12 && os.totalmem() >= 24 * 1024 ** 3 ? Math.min(4, Math.floor(os.cpus().length / 4)) : 1' 2>/dev/null) || slots=1
    fi
    if [[ ! $slots =~ ^[1-9][0-9]*$ ]] || ! [ "$slots" -gt 0 ] 2>/dev/null; then
        echo "$setting must be a positive integer (THROW_TEST_SLOTS takes precedence over DEV_TEST_SLOTS)." >&2
        return 2
    fi

    turn_dir=${DEV_TURN_DIR:-${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}/dev-turn-slots-$(id -u)}
    mkdir -p -m 700 "$turn_dir"
    if [[ ! -O $turn_dir ]]; then
        echo "$turn_dir belongs to another user; set DEV_TURN_DIR to a directory of your own." >&2
        return 2
    fi

    checkout=$(git -C "$repo_root" rev-parse --absolute-git-dir)
    exec 8>>"$checkout/throw-turn.lock"
    if ! flock -n 8; then
        echo "Waiting for another run in $repo_root."
        flock 8
    fi

    exec 7>>"$turn_dir/queue.lock"
    if ! flock -n 7; then
        echo "Queued behind earlier runs for a dev test slot."
        flock 7
    fi
    local announced=false holders=()
    while :; do
        for ((slot=1; slot<=slots; slot++)); do
            lock="$turn_dir/slot-$slot.lock"
            exec 9>>"$lock"
            if flock -n 9; then
                echo "$1 in $repo_root since $(date +%H:%M)" >"$lock"
                # Let the next run in line take the head of the queue.
                exec 7>&-
                return 0
            else
                status=$?
                [[ $status == 1 ]] || return "$status"
            fi
            exec 9>&-
            if ! $announced; then
                holders+=("  Slot $slot: $(<"$lock")")
            fi
        done
        if ! $announced; then
            echo "Waiting for a free dev test slot. Active runs:"
            printf '%s\n' "${holders[@]}"
            announced=true
        fi
        sleep 1
    done
}

has_yes_flag() {
    local argument
    for argument in "$@"; do
        [[ "$argument" == "-y" || "$argument" == "--yes" ]] && return 0
    done
    return 1
}

# Named volumes start out root-owned; hand them to the host user, then install
# as that user so nothing in the bind-mounted checkout ends up owned by root.
install_dependencies() {
    docker volume create throw-pnpm-store >/dev/null
    "${compose[@]}" run --rm --no-deps -u root app sh -c '
        chown "$1:$2" /workspace/node_modules /workspace/apps/*/node_modules \
            /workspace/packages/*/node_modules /pnpm-store /pnpm-cache
    ' sh "$THROW_UID" "$THROW_GID"
    "${compose[@]}" run --rm --no-deps app pnpm install --frozen-lockfile
}

# Docker creates missing volume mount points inside the bind mount as root,
# which would block a host `pnpm install`. Create them as the host user first.
ensure_mount_points() {
    local dir
    for dir in "$repo_root" "$repo_root"/apps/* "$repo_root"/packages/*; do
        [[ -f "$dir/package.json" ]] && mkdir -p "$dir/node_modules"
    done
    return 0
}

fix_permissions() {
    "${compose[@]}" run --rm --no-deps -u root -v "$repo_root:/cleanup" app sh -c '
        find /cleanup -path /cleanup/.git -prune -o ! -user "$1" -exec chown "$1:$2" {} +
    ' sh "$THROW_UID" "$THROW_GID"
}

ensure_mount_points

command=${1:-help}
[[ $# -eq 0 ]] || shift

case "$command" in
    up)
        "${compose[@]}" build app
        if [[ -n "$(find "$repo_root" -path "$repo_root/.git" -prune -o ! -user "$THROW_UID" -print -quit)" ]]; then
            fix_permissions
        fi
        install_dependencies
        "${compose[@]}" up -d --wait --remove-orphans "$@"
        show_url
        ;;
    install)
        install_dependencies
        ;;
    down)
        # A process that will not stop is reported; the stack still goes down.
        cleanup_status=0
        stop_worktree_processes "$repo_root" || cleanup_status=$?
        "${compose[@]}" down --remove-orphans "$@"
        exit "$cleanup_status"
        ;;
    restart)
        "${compose[@]}" restart "$@"
        ;;
    logs)
        "${compose[@]}" logs -f "$@"
        ;;
    logs-once)
        "${compose[@]}" logs "$@"
        ;;
    ps)
        "${compose[@]}" ps "$@"
        ;;
    url)
        show_url
        ;;
    config)
        "${compose[@]}" config "$@"
        ;;
    migrate)
        "${compose[@]}" exec -T app pnpm db:migrate
        ;;
    generate)
        "${compose[@]}" exec -T app pnpm db:generate "$@"
        ;;
    github-sim)
        "${compose[@]}" exec -T app pnpm --filter @throw/server exec tsx src/dev/githubSim.ts "$@"
        ;;
    activity-sim)
        "${compose[@]}" exec -T app pnpm --filter @throw/server exec tsx src/dev/activitySim.ts "$@"
        ;;
    seed)
        "${compose[@]}" exec -T -e "THROW_SEED_PROFILE=${1:-demo}" app pnpm db:seed
        ;;
    check)
        wait_for_turn check
        "${compose[@]}" exec -T app pnpm check
        ;;
    production-smoke)
        wait_for_turn production-smoke
        node "$repo_root/scripts/production-smoke.mjs"
        ;;
    test)
        wait_for_turn test
        "${compose[@]}" exec -T app pnpm test "$@"
        ;;
    build)
        wait_for_turn build
        "${compose[@]}" exec -T -e "THROW_CHANNEL=${1:-dev}" app pnpm build
        ;;
    e2e)
        # Playwright runs on the host (it needs a browser) against this stack.
        wait_for_turn e2e
        # HMR timestamps give direct imports in tests a second copy of module state.
        # Start with a fresh Vite process and wait for the API before signing up users.
        "${compose[@]}" up -d --no-deps --wait --force-recreate app
        E2E_BASE_URL="http://localhost:$(env_value THROW_PORT)" \
            pnpm --dir "$repo_root" exec playwright test "$@"
        ;;
    android)
        # Runs on the host (adb, JDK, SDK). Both modes install the separate Throw Dev app.
        static=false
        usb=false
        cap_args=()
        for argument in "$@"; do
            case "$argument" in
                --static) static=true ;;
                --usb) usb=true ;;
                *) cap_args+=("$argument") ;;
            esac
        done
        command -v adb >/dev/null || { echo "adb not found; install Android platform-tools." >&2; exit 1; }
        if ! adb devices | awk 'NR > 1 && $2 == "device" { found = 1 } END { exit !found }'; then
            echo "No Android device connected. Plug in over USB or run 'adb connect <ip>:<port>'." >&2
            exit 1
        fi
        # So `down` and worktree removal can stop a live-reload session left running.
        record_android_session "$repo_root"
        "$repo_root/scripts/dev.sh" up
        port=$(env_value THROW_PORT)
        host=$(env_value THROW_PUBLIC_HOST)
        forward=()
        if $usb; then
            # Reach the dev server through adb instead of Tailscale.
            host=localhost
            forward=(--forwardPorts "$port:$port")
        fi
        # The directory alone says nothing: Docker creates an empty one on the host for each
        # node_modules volume it mounts.
        [[ -x "$repo_root/apps/web/node_modules/.bin/cap" ]] || pnpm --dir "$repo_root" install
        # Always the dev app, whatever the caller's environment says: a debug-signed build under
        # a released id makes the installer uninstall that app, along with its unsynced changes.
        export THROW_CHANNEL=dev
        if $static; then
            # Always rebuild: the bundled app cannot pick up later source changes.
            export THROW_DEV_SERVER_URL="http://$host:$port"
            pnpm --dir "$repo_root/apps/web" build
            echo "Installing bundled Throw Dev without live reload, using $THROW_DEV_SERVER_URL for the API."
            pnpm --dir "$repo_root/apps/web" exec cap run android "${forward[@]}" "${cap_args[@]}" --flavor dev
        else
            unset THROW_DEV_SERVER_URL
            # Live reload ignores the copied assets, so any web build will do.
            [[ -f "$repo_root/apps/web/dist/index.html" ]] || pnpm --dir "$repo_root/apps/web" build
            echo "Live reload from http://$host:$port. Keep this running; Ctrl+C restores the Capacitor config."
            pnpm --dir "$repo_root/apps/web" exec cap run android \
                --live-reload --host "$host" --port "$port" "${forward[@]}" "${cap_args[@]}" --flavor dev
        fi
        ;;
    shell)
        "${compose[@]}" exec app bash
        ;;
    exec)
        # Without a TTY, so scripts and tests can drive a process in the container.
        "${compose[@]}" exec -T app "$@"
        ;;
    backup)
        "${compose[@]}" exec -T app pnpm --silent --filter @throw/server backup "$@"
        ;;
    psql)
        "${compose[@]}" exec postgres psql -U throw -d throw "$@"
        ;;
    fix-permissions)
        # Git cannot remove a worktree containing files the host user does not own.
        fix_permissions
        ;;
    reset|destroy)
        targets="Docker volumes"
        [[ "$command" == "destroy" ]] && targets="Docker volumes and built images"
        if ! has_yes_flag "$@" && ! confirm "Delete all $targets for $(env_value COMPOSE_PROJECT_NAME)?"; then
            echo "Cancelled."
            exit 1
        fi
        if [[ "$command" == "reset" ]]; then
            # Keep the built image so the restart does not rebuild it.
            "${compose[@]}" down -v --remove-orphans
            "$0" up
        else
            cleanup_status=0
            stop_worktree_processes "$repo_root" || cleanup_status=$?
            # --rmi local removes only images Compose built (those without an image: tag),
            # so pulled ones such as postgres and electric stay.
            "${compose[@]}" down -v --remove-orphans --rmi local
            exit "$cleanup_status"
        fi
        ;;
    help|-h|--help)
        cat <<'USAGE'
Usage: ./scripts/dev.sh <command>

  up                  Build, install dependencies and start this worktree's stack
  down                Stop the stack, keeping its database. On Linux, also stop this
                      worktree's Android live reload
  restart [service]   Restart all services or one (app, postgres, electric)
  logs [service]      Follow logs
  logs-once [service] Print current logs without following
  ps                  Show this worktree's containers
  url                 Print this worktree's URL
  config              Render the effective Compose configuration
  install             Reinstall dependencies after lockfile changes
  migrate             Apply committed migrations
  generate            Generate a migration from the Drizzle schema
  github-sim EVENT [TASK] [options]  Send a signed webhook to this worktree's demo Throw project
    ping | release | tag                     --tag defaults to v0.2.0
    pr-draft | pr-ready | pr-close | pr-merge | checks-pending | checks-fail | checks-pass
    review-changes | review-approve | issue-open | issue-close
    Example: ./scripts/dev.sh github-sim pr-ready THR-1
    PR/issue number defaults to the task number. Use --pr N or --issue N to select another.
    For manual connections: --repo OWNER/REPO --token URL_TOKEN --secret SIGNING_SECRET
    --url BASE_URL overrides the app URL (as reachable from the worktree's app container).
  activity-sim [options]  Make unread Activity for the seeded admin: an agent of theirs
                      comments on random open tasks and changes their priority over MCP
    --tasks N (default 3) --project KEY --workspace NAME --agent NAME (default Dev agent)
    --mention (address the comments to the account) --comment-only
    --email EMAIL --password PASSWORD for another account
    Example: ./scripts/dev.sh activity-sim --tasks 5 --project THR --mention
  seed [demo|basic]   Re-run idempotent seeding
  check               Lint, typecheck, unit tests and build (in the container)
  production-smoke    Disposable production boot, backup and restore check
  test [args]         Unit tests (in the container)
  build [channel]     Build all packages (in the container; dev by default, or stable, preview)
  e2e [args]          Playwright from the host (2 or 4 workers; override with E2E_WORKERS)
  android [--static] [--usb] [--target <id>]
                      Install Throw Dev on a connected device (host adb, JDK 21, SDK 36)
                      Default: live reload; --static: bundled code for offline testing
                      --usb: forward this worktree's port through adb (USB or wireless adb)
                      Other options pass to cap run; the channel is always dev
  shell               Open a shell in the app container
  exec <command>      Run a command in the app container without a TTY
  backup [args]       Server backup CLI for this worktree
  psql [args]         Open psql against this worktree's database
  fix-permissions     Return ownership of generated files to the host user
  reset [-y]          Delete this worktree's volumes and start fresh
  destroy [-y]        Stop the stack and host processes, delete volumes and built images

check, test, build, production-smoke and e2e queue for a host-wide pool of test slots
shared with the companion repos ($DEV_TURN_DIR, default $XDG_RUNTIME_DIR/dev-turn-slots-<uid>).
The pool has one slot, or a quarter of the logical CPUs up to four on hosts with at least
12 logical CPUs and 24 GiB RAM. Set DEV_TEST_SLOTS (or THROW_TEST_SLOTS, which wins) to override.
USAGE
        ;;
    *)
        echo "Unknown command: $command" >&2
        echo "Run ./scripts/dev.sh help for available commands." >&2
        exit 2
        ;;
esac
