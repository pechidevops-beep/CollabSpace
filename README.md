# CollabSpace

**CollabSpace** is a collaborative cloud workspace, Git-style repository manager, coding assessment platform, and sandboxed multi-file Java & Python IDE built with React, Vite, Supabase, Node.js/Express, Redis, NGINX, and Docker.

---

## 1. Project Completion & Readiness Level

| Area | Status | What Is Implemented |
| :--- | :--- | :--- |
| **Frontend Application** | **Feature-complete beta** | Full React SPA with Landing, Auth (Email + Google OAuth), Dashboard, Workspaces, Repository Explorer, Classroom Assessments, Settings, Command Palette (`Ctrl+K`), Dark/Light themes, `"Run fresh"` cache-bypass control, and Monaco IDE Editor. Vite production build compiles cleanly (`3578` modules). |
| **Code Execution Engine** | **Hardened, sandbox tested locally** | Multi-file **Java (OpenJDK 17)** and **Python (3.11)** execution server with AST pre-validation, Java canonical class mapping, `stdin` support, single-flight request coalescing, and deterministic result caching (`noCache` / assignment & grading / non-deterministic API bypass). Runs in hardened Docker sandboxes (`--network=none`, `--read-only`, `--cap-drop=ALL`, `512m` Java / `384m` Python memory, PID/output limits) behind a scoped `docker-socket-proxy`; unsandboxed local fallback requires both `NODE_ENV=development` and `ALLOW_UNSAFE_LOCAL_EXEC=true` (refused in Docker Compose & production). |
| **Scalability, Gateway & Infra** | **Designed for horizontal scaling, not load-tested** | NGINX API Gateway & Reverse Proxy, `least_conn` load balancing across 2 execution replicas (`execution-1`, `execution-2`), credential-keyed + shared-campus-NAT NGINX limits paired with Redis per-user sliding-window Lua limits, password-authenticated internal Redis (`--requirepass`, no published host port), least-privilege `docker-socket-proxy` on an `internal: true` network, and full `docker-compose.yml` orchestration. |
| **Database & Security (Phase D)** | **Code complete / migration ready** | 18-table Postgres schema, strict 4-role RBAC (`owner`, `admin`, `contributor`, `viewer`), RLS policies, `app_private` security-definer helpers, PR/workspace triggers, and join rate-limiting bundled in `supabase/apply_live.sql`. Pending manual SQL cutover on hosted Supabase TEST/LIVE projects (see [docs/test-runbook.md](docs/test-runbook.md)). |
| **Automated Testing** | **63 Server + 8 Socket-Proxy Unit Tests Passing** | `npm run test:server` (`63/63` passing) and `node --test docker-socket-proxy/proxy.test.js` (`8/8` passing). Real Docker container tests (`npm run test:integration`, `9` specs) and live DB tests (`npm run test:rls`, `19` specs) require a live Docker daemon / Supabase service-role credentials. |

---

## 2. Deployment Target

- **Primary Runtime Target**: Containerized Linux host or VM running Docker Engine and Docker Compose (`docker-compose.yml`) for the NGINX gateway (`:8080`), React static frontend, two stateless `execution-server` replicas (`execution-1`, `execution-2`), internal Redis store, and `docker-socket-proxy`, paired with managed **Supabase** (PostgreSQL, GoTrue Auth, Realtime).
- **Classroom / Shared-NAT Design**: Intended for university programming classes and team workspaces where dozens of students share a single campus NAT public IP address.
- **Local Development Option**: Individual contributors can run Vite + `execution-server` directly on Windows/macOS/Linux; if Docker Desktop is stopped in `NODE_ENV=development`, local execution only runs when explicitly opted in via `ALLOW_UNSAFE_LOCAL_EXEC=true` (blocked in Docker/Compose and non-development environments).

---

## 2. Tech Stack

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
- **Least-Privilege Docker Socket Proxy**: `docker-socket-proxy/server.js` isolating `/var/run/docker.sock` behind label, image, mount, and endpoint allowlists over `sandbox-control-net` (`internal: true`)
- **Containerization**: Docker & Docker Compose (`Dockerfile`, `execution-server/Dockerfile`, `gateway/Dockerfile`, `docker-socket-proxy/Dockerfile`, `docker-compose.yml`) using `volume-subpath` mounts on `collabspace-sandbox`

---

## 3. System Architecture & Infrastructure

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
  2. Execution caching & coalescing: Deterministic playground runs (`ok`, `compile_error`) keyed by SHA-256 of `{ language, files, stdin, entryFile }` stored in Redis + bounded LRU memory cache; concurrent identical requests coalesce via `inFlightExecutions` before consuming a concurrency slot. Caching is bypassed (`X-Cache: BYPASS`) for assignment/grading endpoints & contexts, explicit `noCache` / `"Run fresh"` requests, and sources matching random/time/UUID API patterns.
  3. Auth token cache: SHA-256 hashed JWT cache clamped to token `exp` with bounded LRU eviction (`MAX_TOKEN_CACHE_SIZE=5000`).

---

## 4. UI & Design System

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

## 5. Page-by-Page Workflows & Execution Levels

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
- **Execution Level**: **Full multi-file IDE + real sandboxed Java & Python execution (Docker in prod/when running, local dev fallback when Docker Desktop is closed in `development`)**.

### 7. Settings Page (`/app/settings`)
- **File**: `src/features/workspace/pages/SettingsPage.jsx`
- **Workflow**: Updates user `full_name` in `profiles`, toggles Dark/Light theme (`ThemeToggle`), and displays account email and user ID.
- **Execution Level**: **Full live profile persistence + persistent theme state**.

---

## 6. Running the Application

### Option A: Full Docker Stack (Gateway + Load Balancing + Redis + 2 Execution Replicas)
1. Ensure **Docker Desktop** is open.
2. Build the sandbox images (first time or after Dockerfile updates):
   ```powershell
   npm --prefix execution-server run docker:build
   ```
3. Start the entire stack:
   ```powershell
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
3. Open **http://localhost:5173**. *(Uses Docker sandboxes automatically if Docker Desktop is running, or local Python/Java fallback in `development` mode if Docker Desktop is closed.)*

### Verification & Test Commands
```powershell
npm run build                               # Vite production build (3578 modules)
npm run test:server                         # Execution-server unit, cache, auth, rate-limit & fallback tests (63 passing)
node --test docker-socket-proxy/proxy.test.js # Scoped Docker socket proxy policy tests (8 passing)
npm run test:integration                    # Real Docker container sandbox hardening tests (requires Docker)
npm run test:rls                            # Supabase RLS & role-matrix tests (requires .env.test + SUPABASE_SERVICE_ROLE_KEY)
```

---

## 7. Measured Capacity

Only directly measured workspace and local-runtime metrics are reported here; all load and cluster benchmarks remain `TBD` pending sustained load testing.

| Metric | Measured Value | Notes |
| :--- | :--- | :--- |
| **Python Scientific Stack Import RSS** *(local Python 3.12.10)* | Base `14.5 MB` -> `+ numpy` `31.2 MB` -> `+ pandas` `89.5 MB` -> `+ scipy` `139.1 MB` -> `+ matplotlib` (`Agg` + `pyplot`) **`178.2 MB`** | Peak Python heap via `tracemalloc`: `71.4 MB` (`891.6 MB` virtual commit). Justifies raising `PYTHON_MEMORY_LIMIT` from `128m` to **`384m`** (`178.2 MB` RSS + `64 MB` `/tmp` tmpfs + headroom). |
| **Java Sandbox Memory Limit** *(configured)* | `512m` | Verified by `dockerSandbox.test.js` (`512m` flag check); live container RSS not profiled here (`TBD`). |
| **Frontend Production Bundle** | `3578` modules (`vite build`) | Largest bundle: `EditorPage` `3,889.49 kB` (`1,014.04 kB` gzip). |
| **Unit / Policy Verification** | `63/63` (`execution-server`) + `8/8` (`docker-socket-proxy`) | Verified after latest hardening edits without a running Docker daemon. |
| **Sustained Throughput (RPS)** | `TBD` | Multi-replica NGINX + Redis + Docker throughput not yet load-tested. |
| **Execution Latency (`p50` / `p95` / `p99`)** | `TBD` | End-to-end latency under concurrent classroom load not yet benchmarked. |
| **Concurrent Sandbox Capacity** | `TBD` | Configured per-instance cap `MAX_CONCURRENT_RUNS=4`, `MAX_USER_CONCURRENCY=1`, `MAX_QUEUE_SIZE=20`; host saturation limit `TBD`. |

---

## 8. Known Limitations

1. **Custom Redis RESP2 Client (`execution-server/src/utils/redisClient.js`)**:
   - Lacks Redis 6+ ACL `AUTH <username> <password>` and `HELLO 3` negotiation, lacks automatic exponential-backoff reconnect/offline command queueing, ignores `rediss://` TLS (`net.createConnection` only), lacks `pipeline()`/`MULTI` batching and write backpressure handling, only parses RESP2 (`Buffer.concat` per chunk; unbounded buffer growth on malformed frames), and lacks Sentinel/Cluster (`MOVED`/`ASK`) routing. Replacing it with `ioredis` is proposed and awaiting approval.
2. **Docker Socket Proxy Residual Risk**:
   - `docker-socket-proxy` removes `/var/run/docker.sock` from `execution-1` and `execution-2` and enforces `collabspace=true` labels, approved sandbox images, `--network=none`, `--read-only`, `--cap-drop=ALL`, `no-new-privileges`, and named volume (`collabspace-sandbox`) constraints, denying `/exec`, `/images`, `/volumes`, `/networks`, and unlabelled containers.
   - **Residual risk**: If Node inside `execution-server` is compromised (RCE), an attacker can still launch compliant CPU/disk-heavy `collabspace=true` containers (DoS), kill or delete other active `collabspace=true` containers, and read/write `/sandbox-tmp`; proxy-to-engine transport on `sandbox-control-net` uses plaintext HTTP (isolated on an `internal: true` bridge) rather than mTLS.
3. **Host Fallback & Non-Deterministic Code Detection**:
   - `ALLOW_UNSAFE_LOCAL_EXEC=true` executes code directly on the host OS without container isolation and is intended only for single-developer offline debugging in `NODE_ENV=development` (refused in Docker Compose and production).
   - Automatic cache bypass for random/time/UUID code uses conservative static regex matching; custom/indirect non-determinism should use the **"Run fresh"** button (`noCache: true`).
4. **Pull Request UI & Pending Live Supabase Cutover**:
   - `src/services/pullRequestService.js` and Phase D PR RLS/triggers exist, while Repository UI centers on tree CRUD, README Markdown preview, and commits.
   - `supabase/apply_live.sql` must still be applied on the target hosted Supabase project and verified with `npm run test:rls`.
