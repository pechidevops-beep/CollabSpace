# CollabSpace

**CollabSpace** is a collaborative cloud workspace, Git-style repository manager, coding assessment platform, and sandboxed multi-file Java & Python IDE built with React, Vite, Supabase, Node.js/Express, Redis, NGINX, and Docker.

---

## 1. Project Completion & Readiness Level

| Area | Status | What Is Implemented |
| :--- | :--- | :--- |
| **Frontend Application** | **Feature-complete beta** | Full React SPA with Landing, Auth (Email + Google OAuth), Dashboard, Workspaces, Repository Explorer, Classroom Assessments, Settings, Command Palette (`Ctrl+K`), Dark/Light themes, `"Run fresh"` cache-bypass control, and Monaco IDE Editor. Vite production build compiles cleanly (`3578` modules). |
| **Code Execution Engine** | **Hardened, sandbox tested locally** | Multi-file **Java (OpenJDK 17)** and **Python (3.11)** execution server with AST pre-validation, Java canonical class mapping, `stdin` support, single-flight request coalescing, and deterministic result caching (`noCache` / `"Run fresh"` and automatic `containsNonDeterministicApi` bypass; automated grading will be server-initiated in a later phase). Runs in hardened Docker sandboxes (`--network=none`, `--read-only`, `--cap-drop=ALL`, `512m` Java / `384m` Python memory, PID/output limits) behind a default-deny `docker-socket-proxy`; unsandboxed local fallback requires both `NODE_ENV=development` and `ALLOW_UNSAFE_LOCAL_EXEC=true` (refused in Docker Compose & production). |
| **Scalability, Gateway & Infra** | **Designed for horizontal scaling, not load-tested** | NGINX API Gateway & Reverse Proxy, `least_conn` load balancing across 2 execution replicas (`execution-1`, `execution-2`), credential-keyed + shared-campus-NAT NGINX limits paired with Redis per-user sliding-window Lua limits, password-authenticated internal Redis (`--requirepass` via required `REDIS_PASSWORD`, no published host port), default-deny `docker-socket-proxy` on an `internal: true` network, and full `docker-compose.yml` orchestration. |
| **Database & Security (Phase D)** | **Code complete / migration ready** | 18-table Postgres schema, strict 4-role RBAC (`owner`, `admin`, `contributor`, `viewer`), RLS policies, `app_private` security-definer helpers, PR/workspace triggers, and join rate-limiting bundled in `supabase/apply_live.sql`. Pending manual SQL cutover on hosted Supabase TEST/LIVE projects (see [docs/test-runbook.md](docs/test-runbook.md)). |
| **Automated Testing** | **63 Server + 8 Proxy + 9 Docker Integration Passing** | `npm run test:server` (`63/63`), `node --test docker-socket-proxy/proxy.test.js` (`8/8`), and `dockerIntegration.test.js` (`9/9` run through `socket-proxy` inside `execution-1`). Live DB tests (`npm run test:rls`, `19` specs) require hosted Supabase service-role credentials. |

---

## 2. Deployment Target

- **Primary Runtime Target**: Containerized Linux host or VM running Docker Engine and Docker Compose (`docker-compose.yml`) for the NGINX gateway (`:8080`), React static frontend, two stateless `execution-server` replicas (`execution-1`, `execution-2`), internal Redis store (`REDIS_PASSWORD` required), and `docker-socket-proxy`, paired with managed **Supabase** (PostgreSQL, GoTrue Auth, Realtime).
- **Classroom / Shared-NAT Design**: Intended for university programming classes and team workspaces where dozens of students share a single campus NAT public IP address. Automated assignment grading will be server-initiated in a later phase rather than submitted through client execution endpoints.
- **Local Development Option**: Individual contributors can run Vite + `execution-server` directly on Windows/macOS/Linux; if Docker Desktop is stopped in `NODE_ENV=development`, local execution only runs when explicitly opted in via `ALLOW_UNSAFE_LOCAL_EXEC=true` (refused in Docker/Compose and non-development environments).

---

## 3. Tech Stack

### Frontend
- **Framework & Build**: React `18.2`, Vite `5.4` (`@vitejs/plugin-react-swc`), React Router `6.22`
- **Styling & Motion**: Tailwind CSS `3.4`, CSS Custom Property Design Tokens, Framer Motion `12`, GSAP `3.14` (`ScrollTrigger`), `clsx`
- **Editor & Utilities**: `@monaco-editor/react` `4.6`, `monaco-editor`, `lucide-react`, `react-markdown`, `jszip` (repository ZIP export)

### Backend & Sandboxed Execution (`execution-server`)
- **Runtime & API**: Node.js, Express `4.18`, `cors`, `dotenv`, `uuid`
- **Auth Verification**: `jose` `6.2` (supports JWKS asymmetric verification, HS256 secret verification, and Supabase Auth REST fallback) with SHA-256 hashed bounded LRU `tokenCache` clamped to JWT `exp`
- **Sandboxes**:
  - **Python (`collabspace-python`)**: `python:3.11.8-slim-bookworm` + `numpy`, `pandas`, `sympy`, `scipy`, `matplotlib`, `networkx`, `requests`, `pytest`
  - **Java (`collabspace-java`)**: `eclipse-temurin:17.0.10_7-jdk-jammy` + `gson`, `org.json`, `commons-lang3` under `/opt/java-libs/*`

### Database, Auth & Realtime
- **Supabase**: PostgreSQL, Row Level Security (RLS), GoTrue Auth (Email/Password + Google OAuth), Realtime (`postgres_changes` for live activity feed), RPCs (`join_workspace`, `regenerate_join_code`, `list_workspace_members`, `notify_workspace_members`)

### Infrastructure, Gateway & Scaling
- **Reverse Proxy / API Gateway / Load Balancer**: NGINX `1.27-alpine` (`gateway/nginx.conf`, `frontend.nginx.conf`)
- **Distributed Cache & Rate Limiter**: Password-protected Redis (`redis:alpine`, `--requirepass`, internal network only) via custom zero-dependency RESP2 TCP client (`execution-server/src/utils/redisClient.js`)
- **Least-Privilege Docker Socket Proxy**: `docker-socket-proxy/server.js` isolating `/var/run/docker.sock` behind a default-deny `HostConfig` allowlist, non-root `User` enforcement, resource caps (`Memory`, `MemorySwap`, `NanoCpus`, `PidsLimit`), run-scoped volume `Subpath` checks, `collabspace=true` container inspection, and `internal: true` networking (`sandbox-control-net`)
- **Containerization**: Docker & Docker Compose (`Dockerfile`, `execution-server/Dockerfile`, `gateway/Dockerfile`, `docker-socket-proxy/Dockerfile`, `docker-compose.yml`) using `volume-subpath` mounts on `collabspace-sandbox`

---

## 4. System Architecture & Infrastructure

```mermaid
flowchart LR
    Browser["Browser / Vite SPA"] -->|":8080"| GW["NGINX API Gateway & Reverse Proxy"]
    GW -->|"/"| FE["Frontend Container (nginx:alpine)"]
    GW -->|"/api/*, /health, /runtimes (least_conn)"| EX1["execution-1 (:4000)"]
    GW -->|"/api/*, /health, /runtimes (least_conn)"| EX2["execution-2 (:4000)"]
    EX1 <-->|"Rate Limit & Cache (auth)"| Redis["Redis (:6379 internal)"]
    EX2 <-->|"Rate Limit & Cache (auth)"| Redis
    EX1 -->|"DOCKER_HOST (:2375 internal)"| SP["docker-socket-proxy"]
    EX2 -->|"DOCKER_HOST (:2375 internal)"| SP
    SP -->|"Filtered Docker Socket"| SB["Isolated Java / Python Sandbox Containers"]
    Browser <-->|"Auth, RLS Queries & Realtime"| Supa["Supabase (Postgres + Auth)"]
```

- **Reverse Proxy & API Gateway (`gateway/nginx.conf`)**: Injects `X-Request-ID`, `X-Gateway`, `X-Upstream-Addr`, security headers, enforces a `2 MB` body cap, and returns structured JSON for `413`, `429`, `502`, and `504` errors.
- **Load Balancing**: `least_conn` across `execution-1:4000` and `execution-2:4000` with `keepalive 32` and passive health checks (`max_fails=3 fail_timeout=15s`).
- **Rate Limiting**:
  1. Edge layer at NGINX: `/api/run` is keyed per `Authorization` Bearer credential signature/token (`60r/m`, `burst=15`) with a high shared-campus-NAT IP DDoS ceiling (`600r/m`, `burst=120`, `limit_conn 100`) instead of strict `30r/m` per IP so concurrent students behind college NAT do not throttle each other.
  2. Application sliding-window rate limiter (`rateLimiter.js`) backed by Redis Lua `EVAL` sorted sets (with in-memory fallback), enforcing authoritative per-user quotas and emitting `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `429 Retry-After`.
- **Caching**:
  1. Edge caching: Immutable `Cache-Control` for Vite `/assets/` + NGINX `proxy_cache` (`api_cache`) for `GET /runtimes`.
  2. Execution caching & coalescing: Deterministic playground runs (`ok`, `compile_error`) keyed by SHA-256 of `{ language, files, stdin, entryFile }` stored in Redis + bounded LRU memory cache; concurrent identical requests coalesce via `inFlightExecutions` before consuming a concurrency slot. Caching is bypassed (`X-Cache: BYPASS`) for explicit `noCache` / `"Run fresh"` requests and sources matching `containsNonDeterministicApi` (random/time/UUID APIs). Client-facing assignment/grading execution routes were removed; grading will be server-initiated in a later phase.
  3. Auth token cache: SHA-256 hashed JWT cache clamped to token `exp` with bounded LRU eviction (`MAX_TOKEN_CACHE_SIZE=5000`).

---

## 5. UI & Design System

Built around an **Apple-inspired Obsidian / Daylight surface system** defined via CSS RGB channel tokens in `src/index.css` and `tailwind.config.cjs`:
- **Themes**:
  - **Dark Mode (Default)**: Canvas `#0B0B0C`, Surface `#141416`, Elevated `#1C1C1F`, Mint Accent `#3DDC97` (`on-accent` `#04120B`).
  - **Light Mode**: Canvas `#FBFBFE`, Surface `#FFFFFF`, Subtle `#F5F5F8`, Mint Accent `#0A7F52` (`on-accent` `#FFFFFF`).
- **Signature Patterns**:
  - **Spotlight Cards (`card.jsx`)**: Cursor-tracking radial highlight and 1px border elevation.
  - **12-Column Bento Grid Dashboard**: Asymmetric `8/4` hero + workspace metrics layout with animated `CountUp` stats and live activity stream.
  - **Focus IDE Layout (`AppLayout.jsx`, `WorkspaceLayout.jsx`)**: Automatically hides the Sidebar, Topbar, and Workspace tabs on `/editor/` routes to dedicate `100dvh` to Monaco Editor, resizable file explorer, and output terminal.
  - **Global Command Palette (`Ctrl+K` / `Cmd+K`)**: Instant keyboard navigation across Dashboard, Workspaces, Settings, Theme toggle, and Sign out.

---

## 6. Page-by-Page Workflows & Execution Levels

### 1. Landing & Auth Pages (`/`, `/auth/login`, `/auth/signup`)
- **Files**: `src/app/LandingPage.jsx`, `src/features/auth/pages/LoginPage.jsx`, `src/features/auth/pages/SignupPage.jsx`, `src/context/AuthContext.jsx`
- **Workflow**: GSAP `ScrollTrigger` showcase for Repositories, Assessments, and Editor -> Email/Password or Google OAuth sign-in via Supabase Auth -> auto-creates/loads user row in `profiles` -> redirects into `/app/dashboard`.
- **Execution Level**: **Full live Supabase Auth + session persistence**.

### 2. Dashboard Page (`/app/dashboard`)
- **File**: `src/features/workspace/pages/DashboardPage.jsx`
- **Workflow**:
  1. Loads user's workspaces, most recently updated repository, latest commit + files, and aggregate counts (`Workspaces`, `Repositories`, `Members`).
  2. Subscribes to Supabase Realtime `activities` inserts for live feed updates.
  3. Provides **Continue where you left off -> Open editor** (`/app/workspace/:workspaceId/editor/:repoId`), plus quick modals for **New repo**, **Create workspace**, **Join with code** (via rate-limited `join_workspace` RPC), and **New assignment** (`/assessments`).
- **Execution Level**: **Full live DB queries + Realtime WebSocket feed + RPC workspace joining**.

### 3. Workspaces & Workspace Overview (`/app/workspaces`, `/app/workspace/:workspaceId`)
- **Files**: `src/features/workspace/pages/WorkspacesPage.jsx`, `WorkspaceLayout.jsx`, `WorkspacePage.jsx`, `src/hooks/usePermissions.js`
- **Workflow**:
  1. Lists all workspaces (`team` or `classroom`) with role badges (`owner`, `admin`, `contributor`, `viewer`).
  2. Inside a workspace: displays repositories grid, member list (via `list_workspace_members` RPC, which hides teammate emails from non-staff), `TEAM-XXXXXXXX` join code card with copy & staff-only **Regenerate** (`regenerate_join_code` RPC), repository creation form, and role management / member removal for owners/admins.
- **Execution Level**: **Full RBAC + RLS enforcement + RPC-backed member privacy & join-code management**.

### 4. Assessments & Assignments (`/app/workspace/:workspaceId/assessments`, `.../assignment/:assignmentId`)
- **Files**: `src/features/classroom/pages/ClassroomPage.jsx`, `AssignmentPage.jsx`
- **Workflow**:
  1. **Staff (`owner` / `admin`)**: Create assignments with due dates and max points, view student submission profiles, grade submissions (`gradeSubmission`), or return work for revision (`returned` status).
  2. **Students (`contributor`)**: View active/past assignments and submission status (`Pending`, `Submitted`, `Reviewed`, `Returned`), submit/resubmit a repository ID/link (automatically triggering staff notifications in DB), and review grades/feedback.
  3. **Classroom Isolation (RLS)**: Students only see their own repositories in classroom workspaces; staff see all.
  4. **Automated Grading Roadmap**: Public `/api/assignments/...` and `/api/grading/run` execution endpoints were removed; automated grading will be server-initiated in a later phase.
- **Execution Level**: **Full end-to-end assessment lifecycle with DB triggers and role matrix**.

### 5. Repository Page (`/app/workspace/:workspaceId/repo/:repoId`)
- **File**: `src/features/repository/pages/RepositoryPage.jsx`
- **Workflow**:
  1. Fetches repository metadata, full `repository_files` hierarchy, and recent commit history.
  2. Allows creating files/folders, renaming, and recursive folder deletion (with name validation matching DB constraints), renders `README.md` via `react-markdown`, and opens the Monaco IDE via **Open Editor** or clicking any file.
- **Execution Level**: **Full file tree CRUD + commit timeline + Markdown README rendering**.

### 6. Code Editor & Terminal Page (`/app/workspace/:workspaceId/editor/:repoId`)
- **Files**: `src/features/editor/pages/EditorPage.jsx`, `CodeEditor.jsx`, `FileTree.jsx`, `src/services/codeExecutionService.js`
- **Workflow**:
  1. Resizable file explorer (`160px–480px`), multi-tab Monaco editor with unsaved dirty indicators, `Ctrl+S` auto-save + auto-commit snapshot, manual commit dialog, commit history drawer with snapshot restore, single-file download, and full-repo `.zip` export (`JSZip`).
  2. **Code Execution Pipeline (`Run` button)**:
     - Collects all current in-memory tab contents + saved repository files for the active language, sets `entryFile` to the active file, reads optional `stdin` (`\n`-aware), and sends `POST /api/run` with the user's Supabase Bearer JWT.
     - Server validates auth -> enforces rate limits -> checks Redis/LRU execution cache & coalesces concurrent identical runs -> acquires concurrency slot -> executes Java (`javac` + `java` with `/opt/java-libs/*`) or Python (`ast.parse` + `os.execv` in a single container) -> displays `stdout`, `stderr`, `exitCode`, `executionTime`, and `cached` badge in the Output terminal.
      Use **"Run fresh"** (`noCache: true`) to bypass deterministic caching.
- **Execution Level**: **Full multi-file IDE + real sandboxed Java & Python execution (Docker sandbox by default; unsandboxed local fallback requires both `NODE_ENV=development` and `ALLOW_UNSAFE_LOCAL_EXEC=true`, and is refused in Docker Compose & production)**.

### 7. Settings Page (`/app/settings`)
- **File**: `src/features/workspace/pages/SettingsPage.jsx`
- **Workflow**: Updates user `full_name` in `profiles`, toggles Dark/Light theme (`ThemeToggle`), and displays account email and user ID.
- **Execution Level**: **Full live profile persistence + persistent theme state**.

---

## 7. Running the Application

### Option A: Full Docker Stack (Gateway + Load Balancing + Redis + 2 Execution Replicas)
1. Ensure **Docker Desktop** is open and export `REDIS_PASSWORD` (no Compose default; copy the documented dev password from [.env.example](.env.example) for local dev or generate a strong secret in production).
2. Build the sandbox images (first time or after Dockerfile updates):
   ```powershell
   npm --prefix execution-server run docker:build
   ```
3. Start the entire stack:
   ```powershell
   $env:REDIS_PASSWORD = "collabspace-dev-redis-change-me"
   docker compose up -d --build
   ```
4. Open **http://localhost:8080**.
5. Stop with `docker compose down`.

### Option B: Local Development Mode (2 Terminals)
1. **Terminal 1 — Execution Server (`:4000`)**:
   ```powershell
   npm --prefix execution-server start
   ```
2. **Terminal 2 — Frontend (`:5173`)**:
   ```powershell
   npm run dev
   ```
3. Open **http://localhost:5173**. *(Uses Docker sandboxes automatically if Docker Desktop is running. If Docker Desktop is closed, unsandboxed local host fallback only runs when both `NODE_ENV=development` and `ALLOW_UNSAFE_LOCAL_EXEC=true` are explicitly enabled in `execution-server/.env`.)*

### Verification & Test Commands
```powershell
npm run build                               # Vite production build (3578 modules)
npm run test:server                         # Execution-server unit, cache, auth, rate-limit & fallback tests (63 passing)
node --test docker-socket-proxy/proxy.test.js # Scoped Docker socket proxy policy tests (8 passing)
npm run test:integration                    # Real Docker container sandbox hardening tests (9 passing through socket-proxy)
npm run test:rls                            # Supabase RLS & role-matrix tests (requires .env.test + SUPABASE_SERVICE_ROLE_KEY)
```

---

## 8. Measured Capacity

Only directly measured container and workspace metrics are reported here; multi-user load benchmarks remain `TBD`.

| Metric | Measured Value | Notes |
| :--- | :--- | :--- |
| **Python 3.11 Sandbox Cgroup Peak** *(`collabspace-python:latest`, `--memory=384m`)* | Base `6.47 MiB` -> `+ numpy` `39.73 MiB` -> `+ pandas` `92.00 MiB` -> `+ scipy` `132.48 MiB` -> `+ matplotlib` (`Agg` + `pyplot`) `175.13 MiB` -> `+ /tmp plot save` **`179.62 MiB`** | Measured via `/sys/fs/cgroup/memory.peak` inside the read-only container (`ru_maxrss` up to `120.68 MiB`). Confirms previous `128m` limit was below `+scipy` (`132.48 MiB`) and `+matplotlib` (`175–180 MiB`), justifying `PYTHON_MEMORY_LIMIT=384m` (~`204 MiB` headroom incl. `64 MiB` `/tmp` tmpfs). |
| **Java 17 Sandbox Cgroup Peak** *(`collabspace-java:latest`, `--memory=512m`)* | Standalone compile + `-Xmx384m` run: `112.41 MiB` (`117,866,496` bytes); compile + 16 MiB heap allocation probe: **`117.26 MiB`** | Measured via `/sys/fs/cgroup/memory.peak` with Gson, `org.json`, and `commons-lang3` on classpath; `JAVA_MEMORY_LIMIT=512m` retains headroom for `-Xmx384m`, JVM metaspace, and `64 MiB` `/tmp`. |
| **Configured Concurrency Slots** | **`MAX_CONCURRENT_RUNS=8`** per replica (`16` total across 2 Compose replicas), `MAX_USER_CONCURRENCY=1`, `MAX_QUEUE_SIZE=40`, `QUEUE_TIMEOUT_MS=15000` | Each sandbox enforces `CPU_LIMIT=1.0` (`NanoCpus=1000000000`). On the measured `12`-CPU (`7.58 GiB` RAM) Docker Desktop host, running all `16` cross-replica slots simultaneously oversubscribes cores by `1.33x` — lower `MAX_CONCURRENT_RUNS` (e.g. `4–6` per replica) if CPU contention matters, until benchmarked. |
| **Frontend Production Bundle** | `3578` modules (`vite build`) | Largest bundle: `EditorPage` `3,889.49 kB` (`1,014.04 kB` gzip). `Dockerfile` sets `NODE_OPTIONS="--max-old-space-size=4096"` to avoid Alpine 2 GB OOM. |
| **Verification Suites Passed** | `63/63` (`execution-server`), `8/8` (`docker-socket-proxy`), `9/9` (`dockerIntegration` via `socket-proxy`) | Plus live Python 3.11 + `numpy` (`1106 ms`) and Java 17 + `Gson` (`2339 ms`) end-to-end runs through NGINX `:8080` across `execution-1` and `execution-2`. |
| **Sustained Throughput (RPS)** | `TBD` | Multi-replica NGINX + Redis + Docker throughput not yet load-tested. |
| **Execution Latency (`p50` / `p95` / `p99`)** | `TBD` | End-to-end latency under concurrent classroom load not yet benchmarked. |
| **Host Saturation Limit** | `TBD` | Max sustained concurrent sandboxes before host CPU/RAM saturation not yet load-tested. |

---

## 9. Known Limitations

1. **Custom Redis RESP2 Client (`execution-server/src/utils/redisClient.js`)**:
   - Lacks Redis 6+ ACL `AUTH <username> <password>` and `HELLO 3` negotiation, lacks automatic exponential-backoff reconnect/offline command queueing, ignores `rediss://` TLS (`net.createConnection` only), lacks `pipeline()`/`MULTI` batching and write backpressure handling, only parses RESP2 (`Buffer.concat` per chunk; unbounded buffer growth on malformed frames), and lacks Sentinel/Cluster (`MOVED`/`ASK`) routing. Replacing it with `ioredis` is proposed and awaiting approval.
2. **Docker Socket Proxy Residual Risk**:
   - `docker-socket-proxy` removes `/var/run/docker.sock` from `execution-1` and `execution-2` and enforces a default-deny `HostConfig` allowlist, `collabspace=true` labels, approved sandbox images, non-root `User`, `--network=none`, `--read-only`, `--cap-drop=ALL`, `no-new-privileges`, capped `Memory`/`MemorySwap`/`NanoCpus`/`PidsLimit`, and run-scoped `collabspace-sandbox` volume `Subpath` checks, denying `/exec`, `/images`, `/volumes`, `/networks`, and unlabelled containers.
   - **Residual risk**: `socket-proxy` runs as UID `0` inside its hardened (`read_only`, `cap_drop: ALL`, `no-new-privileges`) container so it can connect to `0660 0:0` `/var/run/docker.sock`. If Node inside `execution-server` is compromised (RCE), an attacker can still launch compliant CPU/disk-bounded `collabspace=true` containers (DoS), kill or delete other active `collabspace=true` containers, and read/write `/sandbox-tmp`; proxy-to-engine transport on `sandbox-control-net` uses plaintext HTTP (isolated on an `internal: true` bridge) rather than mTLS.
3. **Host Fallback & Non-Deterministic Code Detection**:
   - `ALLOW_UNSAFE_LOCAL_EXEC=true` executes code directly on the host OS without container isolation and is intended only for single-developer offline debugging in `NODE_ENV=development` (refused in Docker Compose and production).
   - Automatic cache bypass for random/time/UUID code uses conservative static regex matching; indirect/custom non-determinism should use the **"Run fresh"** button (`noCache: true`).
4. **Pull Request UI, Future Grading & Pending Live Supabase Cutover**:
   - `src/services/pullRequestService.js` and Phase D PR RLS/triggers exist, while Repository UI centers on tree CRUD, README Markdown preview, and commits.
   - Automated grading execution will be implemented as a server-initiated workflow in a later phase.
   - `supabase/apply_live.sql` must still be applied on the target hosted Supabase project and verified with `npm run test:rls`.
