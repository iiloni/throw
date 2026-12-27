#!/usr/bin/env bash
# Runs this worktree's isolated development stack. See WORKTREES.md.
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
command=${1:-help}
[[ $# -eq 0 ]] || shift
[[ $command != e2e-production ]] || export THROW_STACK=production

# `production` is a disposable stack with a production build, for browser tests alone
# (docker-compose.e2e.yml). Everything else is about the development stack.
stack=${THROW_STACK:-development}
case "$stack/$command" in
    development/*) ;;
    production/up|production/down|production/e2e|production/e2e-production) ;;
    production/logs|production/logs-once|production/ps|production/url|production/config) ;;
    production/exec|production/psql) ;;
    *) echo "THROW_STACK=$stack has no command $command." >&2; exit 2 ;;
esac
env_file=${THROW_WORKTREE_ENV:-"$repo_root/.env.worktree"}
export THROW_UID=${THROW_UID:-$(id -u)}
export THROW_GID=${THROW_GID:-$(id -g)}
# shellcheck source=scripts/turn-queue.sh
source "$repo_root/scripts/turn-queue.sh"
# shellcheck source=scripts/worktree-processes.sh
source "$repo_root/scripts/worktree-processes.sh"
# shellcheck source=scripts/android-device.sh
source "$repo_root/scripts/android-device.sh"
# shellcheck source=scripts/memory-limit.sh
source "$repo_root/scripts/memory-limit.sh"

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

development=("${compose[@]}")
# The production stack's settings and certificate, made by start_production.
e2e_dir=$repo_root/.e2e
if [[ $stack == production ]]; then
    worktree_env=$env_file
    env_file=$e2e_dir/env
    compose=(
        docker compose
        --project-directory "$repo_root"
        --env-file "$env_file"
        -f "$repo_root/docker-compose.yml"
        -f "$repo_root/docker-compose.e2e.yml"
    )
fi

env_value() {
    awk -F= -v key="$1" '$1 == key {sub(/^[^=]*=/, ""); print; exit}' "$env_file"
}

app_url() {
    if [[ $stack == production ]]; then
        echo "https://localhost:$(env_value THROW_PORT)"
        return
    fi
    echo "http://$(env_value THROW_PUBLIC_HOST):$(env_value THROW_PORT)"
}

show_url() {
    echo "Throw: $(app_url)"
    [[ $stack == development ]] || return 0
    echo "  also http://localhost:$(env_value THROW_PORT)"
}

confirm() {
    local answer
    read -r -p "$1 [y/N] " answer
    [[ "$answer" == "y" || "$answer" == "Y" ]]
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
            /workspace/packages/*/node_modules /pnpm-store /pnpm-cache /data/attachments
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

# Starts the production stack. It builds the image first, unless THROW_E2E_IMAGE names one that is
# there, as in CI.
start_production() {
    local project port database
    project=$(env_file=$worktree_env env_value COMPOSE_PROJECT_NAME)
    # Above the ports of all worktrees, those of Catch included, which has the next 4,000.
    port=$(($(env_file=$worktree_env env_value THROW_PORT) + 8000))
    (
        umask 077
        mkdir -p "$e2e_dir"
        cat >"$env_file" <<ENV
COMPOSE_PROJECT_NAME=${project}_e2e
THROW_PORT=$port
THROW_E2E_IMAGE=${THROW_E2E_IMAGE:-$project:e2e}
BETTER_AUTH_SECRET=$(env_file=$worktree_env env_value BETTER_AUTH_SECRET)
ENV
        # A stack that is up already goes on with the certificate it started with.
        [[ ! -f $e2e_dir/cert.pem ]] || exit 0
        log=$(openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 30 \
            -subj /CN=localhost -addext 'subjectAltName=DNS:localhost' \
            -keyout "$e2e_dir/key.pem" -out "$e2e_dir/cert.pem" 2>&1) || {
            printf 'Could not make a certificate with openssl:\n%s\n' "$log" >&2
            rm -f "$e2e_dir/cert.pem"
            exit 1
        }
    )
    [[ -n ${THROW_E2E_IMAGE:-} ]] || "${compose[@]}" build app
    "${compose[@]}" up -d --no-build --wait --wait-timeout 180 --remove-orphans
    # The image has no seed script, so it runs from the checkout.
    [[ -x "$repo_root/apps/server/node_modules/.bin/tsx" ]] ||
        pnpm --dir "$repo_root" install --frozen-lockfile
    database=$("${compose[@]}" port postgres 5432)
    DATABASE_URL="postgres://throw:throw@$database/throw" ELECTRIC_URL=http://localhost \
        BETTER_AUTH_SECRET=$(env_value BETTER_AUTH_SECRET) BETTER_AUTH_URL=$(app_url) \
        REGISTRATION=open ATTACHMENTS_DIR="$e2e_dir/attachments" THROW_SEED_PROFILE=demo \
        pnpm --dir "$repo_root/apps/server" exec tsx src/db/seed.ts
    show_url
}

# Removes all of it, with its data and the image it built.
stop_production() {
    [[ -f $env_file ]] || return 0
    "${compose[@]}" down -v --remove-orphans
    [[ -n ${THROW_E2E_IMAGE:-} ]] || docker image rm -f "$(env_value THROW_E2E_IMAGE)" >/dev/null
    rm -rf "$e2e_dir"
}

run_production_e2e() {
    local development_url='' status
    # In CI both stacks can be up, and then this also runs the tests that need the other one.
    if [[ -n ${GITHUB_ACTIONS:-} && -n $("${development[@]}" ps -q --status running app) ]]; then
        development_url=http://localhost:$(env_file=$worktree_env env_value THROW_PORT)
    fi
    # The tests call this script too, which THROW_STACK sends to the same stack.
    E2E_BASE_URL=$(app_url) E2E_DEVELOPMENT_URL=$development_url \
        NODE_EXTRA_CA_CERTS="$e2e_dir/cert.pem" \
        run_with_memory_limit "$e2e_memory" \
        pnpm --dir "$repo_root" exec playwright test "$@" || {
        status=$?
        explain_app_memory 0
        return "$status"
    }
}

ensure_mount_points

case "$command" in
    up)
        if [[ $stack == production ]]; then
            start_production
            exit
        fi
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
        if [[ $stack == production ]]; then
            stop_production
            exit
        fi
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
        # drizzle-kit asks whether a change is a rename, which needs a terminal.
        tty=(-T)
        [[ -t 0 && -t 1 ]] && tty=()
        "${compose[@]}" exec "${tty[@]}" app pnpm db:generate "$@"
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
        run_in_app app pnpm check
        ;;
    production-smoke)
        wait_for_turn production-smoke
        node "$repo_root/scripts/production-smoke.mjs"
        ;;
    test)
        wait_for_turn test
        run_in_app app pnpm test "$@"
        ;;
    build)
        wait_for_turn build
        run_in_app -e "THROW_CHANNEL=${1:-dev}" app pnpm build
        ;;
    e2e)
        # Playwright runs on the host (it needs a browser) against this stack.
        wait_for_turn e2e
        if [[ $stack == production ]]; then
            run_production_e2e "$@"
            exit
        fi
        # HMR timestamps give direct imports in tests a second copy of module state.
        # Start with a fresh Vite process and wait for the API before signing up users.
        "${compose[@]}" up -d --no-deps --wait --force-recreate app
        E2E_BASE_URL="http://localhost:$(env_value THROW_PORT)" \
            run_with_memory_limit "$e2e_memory" \
            pnpm --dir "$repo_root" exec playwright test "$@" || {
            status=$?
            # The container is new, so whatever its limit ended was in this run.
            explain_app_memory 0
            exit "$status"
        }
        ;;
    e2e-production)
        # One turn for all of it. The development stack is not needed, and can be down.
        wait_for_turn e2e
        trap stop_production EXIT
        # What a run that was killed left behind.
        stop_production
        start_production
        run_production_e2e "$@"
        ;;
    android)
        # Runs on the host (adb, JDK, SDK). Both modes install the separate Throw Dev app.
        static=false
        usb=false
        target=''
        extra_args=()
        while (($#)); do
            case "$1" in
                --static) static=true ;;
                --usb) usb=true ;;
                --target | --target=*)
                    if [[ $1 == --target ]]; then
                        target=${2:-}
                        [[ $# -eq 1 ]] || shift
                    else
                        target=${1#*=}
                    fi
                    [[ -n $target ]] || { echo "--target needs a serial, model or device name." >&2; exit 2; }
                    ;;
                *) extra_args+=("$1") ;;
            esac
            shift
        done
        android_select_device "$target"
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
            pnpm --dir "$repo_root/apps/web" exec cap sync android
            # The task comes last: in `clean assembleDevDebug`, clean must not delete the new APK.
            (cd "$repo_root/apps/web/android" &&
                run_with_memory_limit "$android_memory" ./gradlew "${extra_args[@]}" assembleDevDebug)
            ! $usb || android_forward_port "$port"
            android_install "$repo_root/apps/web/android/app/build/outputs/apk/dev/debug/app-dev-debug.apk"
            android_launch
        else
            unset THROW_DEV_SERVER_URL
            # Live reload ignores the copied assets, so any web build will do.
            [[ -f "$repo_root/apps/web/dist/index.html" ]] || pnpm --dir "$repo_root/apps/web" build
            echo "Live reload from http://$host:$port. Keep this running; Ctrl+C restores the Capacitor config."
            cap_target=$(android_cap_target)
            run_with_memory_limit "$android_memory" \
                pnpm --dir "$repo_root/apps/web" exec cap run android \
                --live-reload --host "$host" --port "$port" "${forward[@]}" "${extra_args[@]}" \
                --target "$cap_target" --flavor dev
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
            # What an e2e-production that was killed left behind.
            [[ ! -d $e2e_dir ]] || THROW_STACK=production "$0" down || cleanup_status=$?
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
  e2e-production [args]
                      The same against a production build, as in CI: builds it, starts a stack
                      of its own, and removes that again. Leaves out tests tagged @development
  android [--static] [--usb] [--target <device>]
                      Install Throw Dev on a connected device (host adb, JDK 21, SDK 36)
                      --target: a serial, the start of one, or part of the model or device
                      name (or set ANDROID_SERIAL). Without it, a terminal gets the only
                      physical device or is asked; agents and scripts must name one
                      Default: live reload; --static: bundled code for offline testing,
                      sending only what changed since the last install
                      --usb: forward this worktree's port through adb (USB or wireless adb)
                      Other options pass to cap run, or to Gradle with --static;
                      the channel is always dev
  shell               Open a shell in the app container
  exec <command>      Run a command in the app container without a TTY
  backup [args]       Server backup CLI for this worktree
  psql [args]         Open psql against this worktree's database
  fix-permissions     Return ownership of generated files to the host user
  reset [-y]          Delete this worktree's volumes and start fresh
  destroy [-y]        Stop the stack and host processes, delete volumes and built images

check, test, build, production-smoke, e2e and e2e-production queue for a host-wide pool of test slots
shared with the companion repos ($DEV_TURN_DIR, default $XDG_RUNTIME_DIR/dev-turn-slots-<uid>).
The pool has one slot, or a quarter of the logical CPUs up to four on hosts with at least
12 logical CPUs and 24 GiB RAM. Set DEV_TEST_SLOTS (or THROW_TEST_SLOTS, which wins) to override.

They also wait for free memory first (DEV_RUN_MEMORY_MB overrides how much, 0 for none).
check, test, build, e2e and the native part of android each have a memory limit: see
scripts/memory-limit.sh.
USAGE
        ;;
    *)
        echo "Unknown command: $command" >&2
        echo "Run ./scripts/dev.sh help for available commands." >&2
        exit 2
        ;;
esac
