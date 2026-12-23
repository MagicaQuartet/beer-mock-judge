# 맥주 모의 심사 (beer-mock-judge)

BJCP 스타일 채점표로 혼자 또는 여럿이 맥주 심사를 연습하는 웹 서비스 (블라인드 채점 → 공개 → 방장 주도 합의).

## Stack

Next.js (App Router) · TypeScript · Tailwind · Prisma (SQLite) · Vitest

## Getting started

```bash
cp .env.example .env
npm install
npx prisma migrate dev
npm run db:seed
npm run dev
```

`migrate dev` also runs the seed when it creates a new database; `npm run db:seed`
is idempotent and is needed when `prisma/dev.db` already existed.

`.env.example` sets `DATABASE_URL="file:./dev.db"`. A relative `file:` path is
resolved against `prisma/` by both the Prisma CLI and the app (`src/lib/db.ts`),
so the database is `prisma/dev.db`. Absolute `file:` paths are used as is.

> **Login over plain HTTP:** by default, production builds (`npm run build && npm start`) set the
> session cookie with `Secure`, so browsers only keep it over HTTPS or on `localhost`. To test on a phone
> over your LAN (`http://192.168.x.x:3000`), use `npm run host` (or `npm run dev -- -H 0.0.0.0`) instead; otherwise login silently
> fails.
>
> To serve a production build over plain-HTTP LAN instead, start it with the opt-in flag
> `BJCP_LAN_HTTP=1` (e.g. `BJCP_LAN_HTTP=1 npm start -- -H 0.0.0.0`). It drops `Secure` from the
> session cookie and changes nothing else (`HttpOnly`, `SameSite=Lax`, path, expiry, the server
> actions' Origin check). Only the exact value `1` turns it on; unset or any other value keeps
> `Secure`. It is read when the server starts, not at `npm run build`.
> - **Set it on the command, or in the environment that starts the server; never in a `.env*`
>   file.** `next start` also loads `.env`, `.env.local`, `.env.production` and
>   `.env.production.local` when it starts, so a line there keeps the flag on for every later start
>   from that folder, including one served over HTTPS.
> - **Use it only for serving over plain HTTP on a trusted LAN:** an operator running `npm start`
>   or the standalone bundle (`dist/server/server-entry.js`) by hand for that purpose; never on an
>   HTTPS or internet-facing deployment. The "보안 주의" below about plain HTTP applies (the
>   dev-mode part doesn't).
> - **The desktop app (#61) doesn't use it:** it serves the LAN over HTTPS with a self-signed
>   certificate (`BJCP_TLS_DIR`, under "Serving HTTPS on the LAN"), which keeps `Secure`. The
>   standalone entry refuses `BJCP_LAN_HTTP=1` together with `BJCP_TLS_DIR`.
> - **What it leaves behind:** sessions issued while the flag was on stay valid for up to 30 days
>   after it is turned off, and they travel with a copied database; a password sent over plain HTTP
>   stays usable, because there is no password change or "log out on all devices" yet (#67).

## 모임에서 호스팅하기

방장의 노트북이 서버가 되고, 참가자는 같은 Wi-Fi에서 각자 휴대폰으로 접속합니다. macOS에서
확인한 방법입니다 (Windows와 Linux에서도 동작하겠지만 주소 자동 감지는 확인하지 않았습니다).

> **보안 주의:** `npm run host`는 암호화되지 않은 HTTP로, 개발 모드로 서비스합니다.
> - 집이나 모임 전용 Wi-Fi처럼 **믿을 수 있는 네트워크에서만** 쓰세요. 카페나 공용 Wi-Fi에서는
>   쓰지 마세요.
> - 같은 네트워크의 누구나 오가는 내용을 엿보거나 바꿔 보낼 수 있습니다. 비밀번호와 로그인 쿠키,
>   다른 심사위원의 공개된 채점표와 첨삭, 초대 코드가 모두 암호화되지 않은 채 오갑니다.
> - 엿본 로그인 쿠키로는 다른 기기에서도 그 계정을 쓸 수 있습니다. 그 쿠키로 로그인한 기기에서
>   로그아웃하거나, 계정을 삭제하거나(모든 로그인이 함께 삭제됨), 로그인한 지 30일이 지나면 끊기며,
>   로그아웃은 그 쿠키만 끊습니다. 시크릿 창을 닫았거나 쿠키를 지운 브라우저에서는 그 기기를 로그아웃할
>   수 없으니, 그 로그인은 계정을 삭제하거나 30일이 지날 때까지 남습니다.
> - 비밀번호를 바꾸는 기능이 없어(#67), 엿본 비밀번호로는 계정을 삭제할 때까지 다시 로그인할 수
>   있습니다. 참가자는 다른 사이트에서 쓰는 비밀번호를 절대 쓰지 마세요.
> - 개발 모드라서 같은 네트워크의 기기가 Next.js 개발 도구에도 접근할 수 있습니다. 소스 맵과
>   오류 상세가 보이고, 노트북에서 편집기로 파일을 여는 기능도 열려 있습니다.
>
> **데스크톱 앱(#61)은 다릅니다:** 같은 Wi-Fi 안에서도 HTTPS로만 서비스하고(`http://` 주소로는
> 응답하지 않습니다), 로그인 쿠키에 `Secure`를 설정합니다. 다만 인증서는 그 노트북이 스스로 만든
> 것(자체 서명 인증서)이라 휴대폰 브라우저가 경고를 보여 줍니다.
> - **경고는 한 번으로 끝나지 않습니다.** Chrome은 허용한 예외를 일주일 동안만 기억하고(Chromium
>   소스 기준), 인증서를 새로 만들면(예: 유효 기간이 30일 안으로 남았을 때, 노트북의 LAN 주소가
>   인증서에 없는 주소로 바뀌었을 때) 어느 브라우저든 다시 경고합니다.
> - **매번 지문을 비교하세요.** 경고 화면이나 브라우저의 인증서 정보에서 인증서 지문(SHA-256)을
>   열어 방장이 보여 주는 지문과 같을 때만 진행하세요. 확인 없이 넘기는 습관이 들면, 같은
>   네트워크의 기기가 이 서버인 척하며 위의 내용(비밀번호, 로그인 쿠키, 채점표, 초대 코드)을 그대로
>   엿보거나 바꿀 수 있습니다. 처음 접속할 때도 마찬가지입니다.
> - 그래서 믿을 수 있는 네트워크에서만 쓰라는 위의 주의는 데스크톱 앱에도 그대로 적용됩니다.

1. 처음 한 번은 위의 Getting started와 똑같이 준비합니다.

   ```bash
   cp .env.example .env
   npm install
   npx prisma migrate dev
   npm run db:seed
   ```

   `npm install` 뒤에는 `npm run host`가 빠진 단계(`.env`, DB, 스타일 목록)를 알려 줍니다.
   `npm install` 전에는 npm이 `tsx: command not found`로 멈춥니다.
2. 노트북과 참가자 휴대폰을 **같은 Wi-Fi**에 연결합니다(위의 보안 주의 참고). 손님용 Wi-Fi처럼
   기기끼리의 연결을 막는 네트워크에서는 접속되지 않습니다.
3. `npm run host`를 실행합니다. 노트북의 LAN 주소(예: `http://192.168.0.23:3000`)와 그 주소의
   QR 코드가 출력됩니다. 휴대폰 카메라로 찍어 가입하거나 로그인합니다.
   - 주소를 잘못 고르면 `npm run host -- --host 192.168.0.23`(또는 `HOST_ADDR`)으로, 포트는
     `--port 4000`(또는 `PORT`)으로 지정합니다. 포트가 이미 쓰이고 있으면 실행하지 않고
     알려 줍니다.
   - 그 아래 Next.js가 출력하는 `Local: http://localhost:…`와 `Network: http://0.0.0.0:…`는
     휴대폰용 주소가 아닙니다. 휴대폰이 접속하면 나오는 "Cross origin request detected"
     경고는 정상이니 무시해도 됩니다.
   - 처음 실행할 때 macOS가 "node가 들어오는 네트워크 연결을 허용하겠습니까?"라고 물으면
     **허용**을 누릅니다. 거부했다면 시스템 설정 → 네트워크 → 방화벽에서 node를 허용합니다.
4. 방을 만들면 방장 화면의 초대 영역에 **초대 QR 코드**가 나옵니다. 참가자가 찍으면 바로
   참가 화면으로 갑니다. QR 코드는 방장에게만, 시작 전(대기 중)에만 보이고, 새 코드를 만들면
   바뀌고 초대를 끄면 사라집니다. 노트북에서는 터미널에 출력된 LAN 주소로 여는 것이 좋습니다.
   `localhost`로 열어도 `npm run host`로 띄웠다면 QR 코드는 LAN 주소로 만들어지고, 그렇지
   않으면 QR 코드 대신 LAN 주소로 열라는 안내가 나옵니다.
5. 심사가 끝날 때까지 노트북이 **잠들지 않게** 합니다. 덮개를 닫지 말고 전원을 연결해 두거나,
   다른 터미널에서 `caffeinate -i`를 실행해 둡니다.

`npm run host`는 개발 모드(`next dev`)로 `0.0.0.0`에 띄웁니다. 운영 빌드(`next start`)는 기본적으로
세션 쿠키에 `Secure`를 붙여 일반 HTTP로는 로그인이 되지 않기 때문입니다(위의 "Login over plain
HTTP"). 운영 빌드를 `BJCP_LAN_HTTP=1`로 띄우면 일반 HTTP로도 로그인되지만, `npm run host`는 아직
이 방법을 쓰지 않습니다. 초대 코드는 비밀번호와 같은 비밀이라 터미널에는 기본 주소만 출력하고, 서버 로그의
`/join/…` 경로와 `code=` 값은 가려서 보여 줍니다. `npm run dev`로 직접 띄우면 가려지지 않습니다.

**기록은 방장 노트북에만 남습니다** (`prisma/dev.db`, 아래 Backup 참고). 참가자는 모임이
끝나기 전, 방장 노트북이 아직 서비스하는 동안 `/history/export`에서 자기 심사 기록을 내려받아
두세요. 그 파일은 나중에 다른 서버에서 가져올 수 있습니다.

**서비스를 실행한 사람이 그 서비스의 운영자입니다.** `/privacy` 8항은 지금 이용하는 서비스를 실행한
사람(모임에서는 서버로 쓰는 노트북에서 실행한 사람)을 운영자이자 개인정보 보호책임자, 문의처로
안내합니다. 4항은 서비스가 개인정보를 제3자에게 제공하거나 처리를 위탁하지 않는다고 안내하므로, 실행한
사람은 데이터베이스 파일(`prisma/dev.db`)과 그 백업을 다른 사람에게 넘기지 않아야 합니다. 데스크톱 앱은
iCloud Drive, OneDrive, Dropbox, Google Drive 같은 클라우드와 동기화되는 폴더로 보이는 곳에는 백업 파일을
저장하지 않으며, 3항과 4항도 그렇게 안내합니다. 폴더 경로로 알아볼 수 없는 동기화(macOS의 데스크톱과 문서
폴더를 iCloud에 동기화하는 경우 등)는 앱이 막지 못하니, 백업은 동기화되지 않는 폴더(예: 다운로드 폴더)나
외장 드라이브에 두세요. 이미 올라갔다면 동기화되는 폴더 밖으로 옮기고 그 서비스의 휴지통과 이전 버전에서도
지워야 합니다(3항). 실행한 사람이 다른 도구(클라우드 백업, 동기화 등)로 데이터베이스나 백업 파일을 클라우드
서비스에 복사하면, 그것은 실행한 사람이 하는 처리 위탁이나 국외 이전이며 그 책임도 실행한 사람에게
있습니다(4항). 회원은 자기 심사 기록을 `/history`에서 파일로 내보내고, 계정을 `/account`에서 직접 삭제할
수 있습니다. 그 밖의 열람, 정정, 처리정지 요구는 실행한 사람에게 하게 되며, 앱에는 이를 처리할 관리
화면이 없습니다.

## Database setup

Apply migrations, then seed the BJCP 2021 style reference (numbers and names
only). The `/styles` page shows an empty notice until styles are seeded, and
`migrate deploy` does not seed:

```bash
npx prisma migrate deploy
npm run db:seed   # idempotent; needs dev dependencies (tsx)
```

For local development, `npx prisma migrate dev` then `npm run db:seed` works
the same way. In Prisma 6, `migrate dev` seeds automatically only when it
creates a new database, and `migrate deploy` never seeds.

## Standalone server bundle

`npm run build:standalone` builds a self-contained production server in
`dist/server/`, the one the desktop app runs. It needs no repo checkout, no
`.env`, no Prisma CLI and no `tsx`: only Node 20.6 or later and a few
environment variables.

```bash
npm run build:standalone
DATABASE_URL="file:/absolute/path/beer-mock-judge.db" PORT=3000 HOSTNAME=127.0.0.1 \
  node dist/server/server-entry.js
```

The repo's pinned Node (22.24.0, `.tool-versions`) needs no flag. Some older
Nodes need `--no-experimental-require-module`; which ones, and the check every
Node with `module.registerHooks` must pass before the entry runs on it, are
under "Contract for callers" (the build's printed `Run:` line adds the flag
only when the Node that built the bundle needs it).

Run `server-entry.js`, not Next's `server.js` next to it. Next's server alone
would listen on every interface (`0.0.0.0`) and skip the migrations.

### Contract for callers

**Environment.** The entry itself reads only the variables below, and settings
never come from files. Every other variable still reaches Node, Next and Prisma
in the same process: `NODE_OPTIONS` can preload code before the entry runs, and
`DEBUG`, `NEXT_*` and `PRISMA_*` change how they behave. So start it with a
minimal environment: these variables plus what the platform needs (`PATH`,
`HOME` or `USERPROFILE`, and `SystemRoot` on Windows), and `SQLITE_TMPDIR`. The
desktop app (#61) does.

`SQLITE_TMPDIR` names the folder where SQLite (Prisma's engine) puts its
temporary files on macOS and Linux, a `VACUUM`'s copy of the whole database
among them; without it they go to `TMPDIR`, then the shared `/var/tmp`. Point
it at a folder of your own, owner-only (`0700`), next to the database, and make
it before every start: SQLite skips a folder that is missing or that it can't
write, and falls back without a word. Don't set `TMPDIR` for this: Node's
`os.tmpdir()` follows it. Windows' SQLite ignores both and uses the account's
temp folder (`TMP`, else `TEMP`). The desktop app uses `data/sqlite-tmp`.

- `DATABASE_URL` (required) is `file:` plus the native absolute path, e.g.
  `file:/Users/me/beer-mock-judge.db` or, on Windows, `file:C:\Users\me\beer-mock-judge.db`.
  - An optional `?name=value&…` query (e.g. `socket_timeout=10`) is kept.
    `connection_limit`, `pool_timeout`, `socket_timeout`,
    `max_connection_lifetime` and `max_idle_connection_lifetime` take whole
    numbers of at most 9 digits, `socket_timeout` (seconds) at most 2147483,
    and no value may hold a space or `#`. Empty pairs (`&&`) are dropped.
  - A `#` is part of the path.
  - Surrounding spaces are dropped.
  - It refuses anything else, without echoing the value: a relative path, a
    `file://` URL (Prisma doesn't percent-decode it), a Windows path without a
    drive, or a malformed query.
  - It refuses a database file in the bundle or below it, where Next serves
    `public/`, `.next/static/` and `static/` to anyone without login and an
    update or a reinstall replaces the rest, or in `BJCP_TLS_DIR` or below it,
    which the remedies of exit 24 would delete. It checks twice:
    - Before creating anything (exit 20): the path as given, its real path,
      and each symlink on the way (the file or a folder above it, even one
      whose target doesn't exist yet), compared by folder identity too, so
      another letter case or Unicode form, or a firmlink, counts. A path it
      can't follow (a link loop, more than 40 links, a folder it can't read)
      is refused as well. This check can't see every path: it reads a `..`
      after a link as text, and compares only text where a folder doesn't
      exist yet.
    - Right after SQLite opens the file, before anything is copied, migrated
      or seeded (exit 21): the file SQLite really opened (SQLite resolves
      links, up to 201, and a `..` after one, itself), and the folder the
      backups go to, beside the path as given; either one is refused too when
      it can't be resolved. On a Windows drive that has no final path to ask
      for (a RAM disk, some virtual disks) that is every start, so keep the
      database, the server folder and `BJCP_TLS_DIR` on a regular local drive.
      On a first start that file is new, so an empty file is left there; an
      existing database is left as it was.
  - Keep the database outside the app folder; its folder may hold
    `BJCP_TLS_DIR` (e.g. `…/data/app.db` beside `…/data/tls`) or the bundle.
    To move an existing one, stop the server and move, never delete or rename:
    the real file (the refusal shows where it is when the path is a link),
    every file beside it whose name starts with its name (`-journal`, `-wal`,
    `-shm`), and the backups beside the path in `DATABASE_URL`
    (`<name>.backup-*`). If `DATABASE_URL` was a link named differently from
    the file it leads to, those backups carry the link's name, so once
    `DATABASE_URL` names the moved file no start recognises them and the
    clean-up in "Backup" never deletes them: delete them yourself once you no
    longer need them to undo an update, at the latest 14 days after the stamp
    in their name.
  - Missing folders are created. On macOS and Linux they, the database and its
    backups are readable by the owner only. Windows ignores those permissions:
    a new folder takes its parent's, so keep the database under your own
    profile (e.g. `%LOCALAPPDATA%`, where the desktop app keeps it), never
    directly under a drive root such as `C:\`, where every local account could
    read it.
  - The validated URL is written back to `DATABASE_URL`, so the app opens the
    file the entry migrated as long as the links on its path stay as they are:
    the app opens the path again at its first query and whenever Prisma reopens
    a connection (`max_idle_connection_lifetime`, `max_connection_lifetime`, or
    a `connection_limit` above 1), and nothing checks those opens.
- `PORT` defaults to 3000.
- `HOSTNAME` must be one of this computer's own IP addresses, or
  `localhost`. It defaults to `127.0.0.1` (this machine only). `0.0.0.0`
  serves every interface over IPv4. `::`, in any spelling such as `::0` or
  `0:0:0:0:0:0:0:0`, serves every interface over IPv4 and IPv6.
  - Refused:
    - a machine name, or a shorthand such as `0`, `0x0` or `0.0`, which Node
      would bind to every interface;
    - a multicast address or the limited broadcast (e.g. `224.0.0.1`,
      `ff02::1`, `255.255.255.255`), with their own message;
    - an IPv6 link-local address (`fe80::…`), with or without a zone, with
      its own message: without a zone the listen fails (macOS) or other
      devices can't reach it, and with one no URL can carry it. A caller
      picking an address from `os.networkInterfaces()`, which lists
      link-local addresses without their zone, should pick a non-internal
      IPv4 address;
    - `0.0.0.0` written as an IPv6 address (`::ffff:0.0.0.0` or `::ffff:0:0`),
      with its own message pointing to `0.0.0.0`: on macOS the ready line
      reports that bind as `::`, so Next sends its own requests (a server
      action's redirect) to `[::1]`, which the IPv4-only listener refuses;
    - any other IPv6 address with a zone (e.g. `::1%lo0`), with its own
      message: Node would listen there, but no URL can carry a zone, so every
      request would fail;
    - any other address no interface of this computer has, including a
      subnet's broadcast address (e.g. `192.168.0.255` on a `/24`), where
      the listen would work but nobody could connect.
  - With any address that isn't loopback (`127.0.0.1`, `::1`, `localhost`),
    such as this computer's LAN address, `0.0.0.0` or `::` (both listen on
    every interface), the server is reachable on the LAN, over plain HTTP
    unless `BJCP_TLS_DIR` is set, so the trusted-network warning under
    "모임에서 호스팅하기" applies either way.
  - Whoever serves it to others is that instance's operator: see the operator
    paragraph under "모임에서 호스팅하기". The database file and its
    `.backup-*` copies (see "Backup") hold every member's data; don't hand
    them to anyone.
  - This is a production build, so its session cookie is `Secure` unless the
    bundle is started with `BJCP_LAN_HTTP=1` (see "Login over plain HTTP").
- `BJCP_TLS_DIR` (optional, #74) serves HTTPS on `HOSTNAME:PORT` with a
  self-signed certificate kept in that folder: see "Serving HTTPS on the LAN"
  below. It must be a native absolute path outside the bundle (and not a
  folder holding it, in any spelling). The folder belongs to the entry
  alone: it replaces `key.pem` and `cert.pem` there whenever it makes a new
  certificate and sets the folder to 0700, so don't point it at a folder
  that holds other files or your own certificate (bringing your own
  certificate isn't supported). A symlink, a folder another user owns, or
  one below a folder or link another user could change, is refused; so is
  one whose path can't be followed to tell whether it overlaps the bundle
  (exit 20).
- `BJCP_LOCAL_PORT` (only with `BJCP_TLS_DIR`) is the port of Next's own
  plain-HTTP listener on `127.0.0.1`. It defaults to `0`, which lets the
  operating system pick one; the ready line says which. It must differ from
  `PORT`.
- `BJCP_LAN_ORIGIN` (the base URL for the invite QR when the head browses on
  `localhost`) and `BJCP_LAN_HTTP` (#59) are passed to the app unchanged.
  With `BJCP_TLS_DIR`, the entry refuses `BJCP_LAN_HTTP=1` (it would drop
  `Secure` from the cookie HTTPS keeps) and a `BJCP_LAN_ORIGIN` other than
  `https://<the address served>:<PORT>`: `https://` in lower case, an IP
  address that isn't loopback or unspecified in any spelling (IPv6 in
  brackets, IPv4 without), `PORT`'s port, and no path or trailing slash. An
  IPv4 address must be written as IPv4: the certificate names it in that
  form only, so an IPv4-mapped spelling such as `[::ffff:192.168.0.10]` is
  refused. The address must be one the HTTPS listener answers on: a
  specific `HOSTNAME` itself, compared by value (so a `HOSTNAME` of
  `::ffff:192.168.0.10` takes `https://192.168.0.10:<PORT>`); for
  `0.0.0.0`, one of this computer's IPv4 addresses; for `::`, any of its
  addresses. With a loopback `HOSTNAME` it is refused, since no other
  device can reach it. Nothing answers plain HTTP there, and the
  certificate names IP addresses only; it names that address too.
- Some settings are overridden:
  - `NODE_ENV` is always `production`.
  - `PRISMA_QUERY_ENGINE_LIBRARY` is always set to the bundle's own engine,
    whatever the caller passed.
  - Looking up a package, by `require`, by `require("#name")` through a
    package's `imports` map, or by `import()`, is confined to the bundle, so
    `NODE_PATH` and any `node_modules` folder above the bundle are ignored, and
    a package missing from the bundle is refused rather than found elsewhere.
    Where Node has `module.registerHooks` (22.15 or later in Node 22, 23.5 or
    later in Node 23, and 24 and later), the entry registers only that hook,
    not `module.register`, which Node has deprecated. Its patches to Node's
    CommonJS lookup (which also cover `imports` maps) stay on every Node.
    - On that path, `import()` is confined by `module.registerHooks` alone.
      The gate tests it on the repo's pinned Node 22.24.0 (#71); it was also
      run on Node 24.3, and for 22.15 it rests on Node's source. So every
      Node that has `module.registerHooks` must pass this check once before
      the entry runs on it, whether or not it gets the flag below: the flag
      doesn't stand in for the check. Run it from a repo checkout after
      `npm ci`, on a computer with IPv6 and a LAN IPv4 address on a `/30` or
      wider subnet, whose temp folder (`TMPDIR`) and every folder above it
      are, on macOS and Linux, neither writable by group or others without
      the sticky bit nor owned by anyone but you or root (the real HTTPS
      starts there run the ancestor check of "Serving HTTPS on the LAN";
      `chmod go-w` fixes a folder of your own), and, on Windows, in a shell
      that may create symlinks (Developer Mode or an elevated one):

      `<that node> scripts/caller-check.mjs`

      It runs every test in `src/lib/standalone/entry.test.ts` of the checkout
      it sits in, under that Node, and fails if any is skipped or registered
      as expected to fail (`fails`). On a Node that can pass, only the LAN
      makes a test there skip: the LAN-address tests without a LAN IPv4
      address, and the subnet-broadcast test with only a `/31` or `/32`.
      Without IPv6 sockets the entry's real starts there fail, since its port
      check probes `::1`. No test there skips by operating system, file system
      or user (#85): those are in `entry-tls-folder.test.ts` beside it, which
      `npm test` runs and the check doesn't, and
      `scripts/caller-check.test.ts` fails if the checked file gains another
      skip or a `fails` test, a read of the operating system or the user, or
      another helper module, in the spellings it knows: it reads the source,
      not what runs, so a rename gets past it. Nothing at run time catches a
      test there that returns early on such a read, sets its own `fails` flag
      while it runs, or overwrites its own failed result (`onTestFinished`
      setting it to passed, which vitest reports as a pass); only review does.
      It has passed with none skipped under Electron 45.8.0's Node (24.24.0)
      on Linux, macOS arm64, macOS x64 and Windows x64, on the desktop
      workflow's runners (`.github/workflows/desktop.yml`); no CI job runs it
      under a plain Node on Windows or Linux. A pass is exit 0 **and** this
      line on stdout, with ` (Electron <version>)` only under Electron:

      `caller check passed on Node <version>[ (Electron <version>)], <binary>: Tests  N passed (N), none skipped.`

      Its Node version, and under Electron its Electron version, must be the
      ones you ship. `<binary>` is the executable that ran the check, as
      `process.execPath` reports it (symlinks resolved): the Node you ran,
      or for Electron the `electron` npm package's binary (below). Anything
      else (a failed, skipped or todo test, a test registered as expected to
      fail, which vitest reports as passed, or vitest itself exiting
      non-zero) prints the cause and exits 1. The check has no time limit of
      its own; run it under one (a CI job's timeout). On a Node without
      `module.registerHooks` it always fails, by design (a guard test): such
      a Node doesn't take this path, and the flag rule below applies there
      instead (#77 tracks enforcing it). The same guard fails it where
      `require()` doesn't load ES modules, e.g. with
      `--no-experimental-require-module` in `NODE_OPTIONS`, which a Node
      with `module.registerHooks` doesn't need. Don't swap in a plain vitest
      run or a `-t` filter: vitest exits 0 when tests are skipped or
      filtered out, and `-t` takes a regex, so a test name with `()` matches
      nothing.
    - For Electron, run it as
      `ELECTRON_RUN_AS_NODE=1 <electron> scripts/caller-check.mjs`, also
      from the checkout: the check needs its `node_modules` (vitest), so it
      can't run inside a packaged app. Use the binary of the `electron` npm
      package at the exact Electron version the app ships; the pass line
      then names that Electron and that binary. Not a packaged or signed
      app's binary: one whose RunAsNode fuse is off ignores
      `ELECTRON_RUN_AS_NODE` and starts the app, and on macOS a signed
      Electron with hardened-runtime library validation refuses vitest's
      unsigned native addon. The npm package's binary is ad-hoc signed.
  - One gap, on some Node versions: the static `import`s of an ES module
    loaded with `require()`. Node loads ES modules with `require()` by default
    from 20.19 in Node 20, from 22.12 in Node 22, and in 23 and later. The
    entry confines those imports too where Node has `module.registerHooks`.
    That leaves Node 20.19 or later in Node 20, 22.12 to 22.14 and 23.0 to
    23.4. The bundle ships no such module today, but on those versions start
    the entry with
    `node --no-experimental-require-module dist/server/server-entry.js`.
    - To decide at run time, ask the Node that will run the entry: pass the
      flag when `process.features.require_module` is true and
      `require("node:module").registerHooks` is not a function.
    - Don't pass it to Node before 20.17: the flag doesn't exist there, and
      Node exits 9 ("bad option") before the entry runs. Nothing older than
      20.19 or 22.12 needs it.
    - Drop it on Node 22.15 or later in Node 22, 23.5 or later in Node 23,
      and Node 24 or later. The flag doesn't replace the check above: on
      those versions the entry registers only `module.registerHooks`, flag
      or not, so that Node needs the check either way. (Node 25.4 renamed the
      flag `--no-require-module` and kept this name as an alias.)
  - The confinement covers only the entry's own thread. A worker thread or a
    Node child process started from the bundle has a loader of its own and
    searches the folders above the bundle again. The bundle starts neither at
    run time today (Next's workers and its telemetry process are dev-only).
- The build deletes the `.env` files Next copies into standalone output. The
  entry refuses to start if a `.env*` file of any letter case sits in its
  folder. Its message says to move the file out of the folder, never to delete
  it (a database copy may be named `.env…`).

**Readiness.** Once the server listens, the entry prints one line on stdout:
`BJCP_SERVER_READY {"address":"127.0.0.1","port":3000}`. Requests sent from
then on are answered as soon as Next has finished starting. Other lines come
before it on stdout (with `BJCP_TLS_DIR` the fingerprint line, then the
database bootstrap's summary and Next's banner), so find the line by its
`BJCP_SERVER_READY ` prefix. With `BJCP_TLS_DIR` the line comes once the
HTTPS listener listens too, and adds two fields:

```
BJCP_SERVER_READY {"address":"0.0.0.0","port":3000,"local":"http://127.0.0.1:53412","tls":{"sha256":"AB:12:…","regenerated":false}}
```

- `local` is Next's own plain-HTTP listener, on `127.0.0.1` only. The
  computer's own browser or window can use it without a certificate warning
  (browsers keep `Secure` cookies on `http://127.0.0.1`).
- `tls.sha256` is the SHA-256 fingerprint of the certificate being served,
  for people to compare with what their phone shows; take it from here only,
  not from the stdout line or `cert.pem`, which a later start may replace.
  `tls.regenerated` is true when this start made it, so phones that
  accepted the old one warn again.

**Exit codes.** Every refusal prints a Korean message on stderr and exits
before the port opens:

| Code | Meaning |
|---|---|
| 20 | The environment or the bundle is unusable: `DATABASE_URL` (also a database file in the bundle or in `BJCP_TLS_DIR` as the check before the open follows its path, or one whose path that check can't follow: a link loop, more than 40 links, a folder it can't read), `PORT`, `HOSTNAME` (including an address this computer doesn't have), `BJCP_TLS_DIR` (also one overlapping the bundle, or whose path can't be followed to tell) or `BJCP_LOCAL_PORT` (including `BJCP_TLS_DIR` with `BJCP_LAN_HTTP=1`, or with a `BJCP_LAN_ORIGIN` other than `https://<the address served>:<PORT>` (an IPv4-mapped address in any spelling included), including one this computer doesn't have under a wildcard `HOSTNAME`), a variable that turns off the graceful stop (`NEXT_MANUAL_SIG_HANDLE`, `NEXT_CPU_PROF` or `__NEXT_PRIVATE_CPU_PROFILE`, when not empty; see "Stopping"), a `.env*` file, no query engine for this platform and CPU, a Node that may not load it (started with `--permission` but without `--allow-addons`, or with `--no-addons`: the query engine is a native addon), or module lookup that can't be confined. Nothing is created. |
| 21 | The database was refused or couldn't be prepared (see below), including when the database file SQLite opened, or the folder its backups go to, is in the bundle or in `BJCP_TLS_DIR`, or either can't be resolved (checked right after the open, before anything is migrated; a first start leaves an empty file). |
| 22 | Another program holds the database file, or the backup copy being written next to it (a previous server, a DB browser, an antivirus scan). Close it and start again. |
| 23 | `PORT`, or a `BJCP_LOCAL_PORT` other than `0`, is already in use. |
| 24 | The `BJCP_TLS_DIR` folder can't be created, set to owner-only or written (permissions, a full disk, a file in the way); is a symlink or another user's; sits below a folder or link another user could change, or one whose path can't be followed (macOS and Linux); or another start held it, or a crashed start's lock there couldn't be removed, for over 5 s. Also, just before Next starts, with or without `BJCP_TLS_DIR`, once the data check (25) has passed: a key or PEM file or a symlink in a folder Next serves without login (the bundle's `public/`, `.next/static/` or `static/`), or one of those folders that is itself a symlink or isn't a folder (a file in its place that starts with a data header, or can't be read, is 25's). A pair that can't be read is made again, not refused. The database is untouched, except that this last check runs after migrating. |
| 25 | Just before Next starts, with or without `BJCP_TLS_DIR`, and before the check of 24: a file named as a database, journal, WAL or backup anywhere in the bundle, or one starting with a SQLite database, journal or WAL header in a folder Next serves without login or in place of one (a hard link or a renamed copy counts), or a folder or file in the bundle the check can't read (a data file can't be ruled out). Its message says to move the file, with the files named after it, out of the bundle and `BJCP_TLS_DIR`, never to delete it. The database is untouched, except that this check runs after migrating. |
| 1 | A crash. This includes Next's own failures, e.g. a port taken between the check and the listen, and with `BJCP_TLS_DIR` the HTTPS listener failing to listen after Next did, or the operating system giving Next's own listener `PORT` itself (`ELOCALPORT`; the entry then closes Next and exits; a restart picks another port); and a stop once the server is ready that nothing listens for (no SIGTERM cleanup registered), which would leave the server running (see "Stopping"). |

25's remedy, which moves a data file and never deletes it, has its own code,
apart from 24's, which may delete a key, a link or `BJCP_TLS_DIR`. A refusal
before 25's check can't rule out data in the bundle, so its message never says
to delete the server folder or to reinstall the app over it: it has the folder
moved aside, or out of the app folder, first. Both are rules for the messages'
wording, not something a code enforces. 25's files may hold members' data, so
a caller that words its own advice for 25 says to move the files the message
names, with the files named after them, out of the app folder and
`BJCP_TLS_DIR`, never to delete them, and not to remove or reinstall the app
before that: removing the app deletes the bundle and every file in it.

**Stopping.** Once the server is ready, a stop runs Next's own cleanup:
nothing new is accepted on `PORT` (with `BJCP_TLS_DIR`, nor on Next's own
`local` listener), requests in flight finish, and the process exits 0 once
they have. With `BJCP_TLS_DIR`, connections still open 10 s later are closed
then (`TLS_SHUTDOWN_DEADLINE_MS`). Without it nothing bounds a request in
flight, nor an upgraded connection (`Upgrade: websocket`), which Next leaves
open when no route matches it: the process then outlives the stop until the
client closes it, or the caller's SIGKILL ends it.

- **How to ask.** Start the entry with an IPC channel (`fork`, or `"ipc"` in
  `stdio`, as the desktop shell does) and stop it with `child.disconnect()`
  alone, then wait for its `exit` event. That works on every operating
  system (run on macOS under Node 22.24.0, and under Electron 45.8.0's Node
  (24.24.0) on Linux, macOS and Windows by the caller check's real-channel
  tests), and the caller dying closes the channel too. On Windows, though, a
  child forked without `detached` (as the desktop shell forks the entry) is
  in a job object that ends it together with its caller (libuv's
  `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, by reading libuv), racing that close:
  it may get no drain or only part of one, and a migration or a VACUUM under
  way is cut off (committed data survives, as after a SIGKILL). That no
  orphan is left was run: the entry tests "never outlives its killed
  parent" and "runs the same cleanup in a child that outlives its killed
  parent" passed under the caller check on win-x64 (the
  `scripts/server-entry.ts` header cites the run). Two more Windows cases
  end the app with no graceful stop, each known by reading only: Windows
  shutting down, restarting or logging off, for which Electron emits no
  `before-quit`, `will-quit` or `quit` (Electron's `app` docs), so the shell
  never disconnects and the entry goes with it; and the NSIS installer or
  uninstaller run while the app is open, which asks in an OK/Cancel box and
  then ends the app's processes with `Stop-Process`, forced about a second
  later if one is left (without PowerShell, `taskkill /IM`, then `/F`;
  app-builder-lib 26.18.0's `allowOnlyOneInstallerInstance.nsh`), so quit
  the app before running either. In all three, a request in flight, a
  migration or VACUUM under way, a backup being written (left empty or
  partial at its target) and what is typed in the window but not saved are
  cut off; committed data survives, as after a SIGKILL. Still, on Windows
  `child.disconnect()` is the only graceful stop another program can ask
  for, since Node's `kill()` there ends the process at once, for SIGTERM as
  for SIGKILL. With a channel, a SIGTERM or SIGINT (Ctrl+C in a terminal)
  is the same stop from the moment the entry's code runs, which can be up to
  about 75 ms after `fork` (macOS; not measured on Windows or Linux); one
  before that ends the process by the signal, before anything is touched.
  Only those two are a stop: SIGHUP (sent when a terminal closes) and SIGQUIT
  keep Node's default at any point, ending the process at once, mid-migration
  or mid-request. Without a channel (a start by hand) only a signal stops it,
  and one before the ready line ends the process at once, whatever it was
  doing.
- **Twice.** A second stop while the first one drains (a signal after the
  channel closed, or a second signal) changes nothing: the cleanup runs
  once, and the process still exits 0.
- **While starting.** A stop asked for before the server is ready lets a
  migration under way finish, and the start's `VACUUM` (#93) if it has
  begun, then exits 0 before Next starts and writes nothing more; with a
  channel, a write that fails because the caller is gone is ignored. A stop
  asked for before the `VACUUM` begins skips it (the next start runs it). One
  asked for once Next has loaded waits for the ready line, then runs the
  cleanup at once.
- **Timing.** Once the ready line is out, send SIGKILL, which ends the process
  with no cleanup, no sooner than 15 s after asking or, if the ready line came
  after asking, 15 s after that line (the database step is then over, and the
  cleanup runs at once). Before the ready line, wait for the exit: the stop
  first waits for the database step, which has no such bound (the backup's
  locked-rename retry alone takes about 60 s, `RENAME_RETRY`, one migration
  may run up to 10 min, `MIGRATION_TIMEOUT_MS`, and the `VACUUM`'s time grows
  with the file: about 5 ms per MB on an Apple M1 Max).
- **The caller's half.**
  - Keep the channel open for as long as the server should run: its
    closing is the stop. Only Node's IPC channel counts, so use `fork`;
    Electron's `utilityProcess` gives none.
  - Call `child.disconnect()` only while `child.connected` is true. On a
    channel that has already closed (the child crashed, was refused or
    stopped), Node emits `error` (`ERR_IPC_DISCONNECTED`) on the
    `ChildProcess`, which throws if nothing listens.
  - After asking, ignore a ready line from that child: a stop asked for
    while Next loads runs once the line is out, so the server it names
    closes at once.
  - Treat any exit after asking as the end of the stop. It is 0 unless a
    refusal or a failure came first: 20, 23 or 24 (the checks before the
    database step), 21 or 22 (the database step), 25 or 24 (the served-folders
    checks just before Next starts), or 1 (a crash). A failure can still end in
    0: when, with `BJCP_TLS_DIR`, the HTTPS listener fails after Next listened,
    the entry exits 1 within 1 s (`FRONT_FAILURE_EXIT_MS`), but a SIGTERM or
    SIGINT in that second runs Next's cleanup, which exits 0 (the failure is on
    stderr). It carries no code, only the signal, when a signal came before the
    entry's code ran (nothing was touched then), when it was SIGHUP or SIGQUIT,
    or when the caller's own SIGKILL ended it.
  - Start another entry on the same database only after the old one's
    `exit`: its listeners stop accepting at once, but it keeps the database
    open until it exits. `PORT` can be bound again right after (run on
    macOS; Windows by reading libuv).
  - Read the child's stdout and stderr until its `exit`, or pass
    `"ignore"`. On Windows a write to a pipe is synchronous (Node's process
    docs, "A note on process I/O"; by reading), so a pipe nobody reads
    blocks the entry, its stop included.
- **What turns it off.** `NEXT_MANUAL_SIG_HANDLE` (Next then registers no
  cleanup), `NEXT_CPU_PROF` and `__NEXT_PRIVATE_CPU_PROFILE` (a profiler
  that exits 0 on the first signal, cutting the drain) are refused when not
  empty (exit 20). These are the ones the entry refuses, not every setting
  that changes the stop: the minimal environment above keeps out the rest,
  namely `NODE_OPTIONS` preloads (`--require`, `--import`), whose own
  handler can exit and cut the drain; `NODE_OPTIONS` flags that act on
  SIGTERM (`--heapsnapshot-signal=SIGTERM` writes the process memory into
  the bundle folder at every stop: members' data and session tokens, the
  TLS private key too; and its listener keeps the exit 1 below from firing;
  `--report-signal=SIGTERM` with `--report-on-signal` writes a diagnostic
  report there); and
  `NODE_UNIQUE_ID`, which runs the entry as a cluster worker that never
  becomes ready. A stop once the server is ready that nothing listens for
  (no SIGTERM cleanup registered) exits 1, rather than leave the server
  running with nothing able to stop it.

### Serving HTTPS on the LAN

With `BJCP_TLS_DIR` set, the entry serves HTTPS on `HOSTNAME:PORT` and
nothing on that port answers plain HTTP (a browser or `curl` gets an empty
reply), whatever `HOSTNAME` is. Next itself listens on `127.0.0.1` only (the
ready line's `local`), and its requests to itself stay there.

- **Connections.** One that doesn't finish its TLS handshake within 10 s is
  closed, without a log line. Over TLS, a request that could change
  something (not GET, HEAD or OPTIONS) whose `Origin` isn't `https://…` gets
  an empty 403: Next's own check on server actions compares only the host.
  On a stop (see "Stopping" above) the HTTPS listener stops accepting,
  requests in flight finish, and connections still open 10 s later are
  closed, upgraded ones (`Upgrade: websocket`) included, on `PORT` and on
  Next's own `local` listener alike.

- **The certificate.** The entry makes it on first use: ECDSA P-256 with
  SHA-256, valid for 397 days, naming `localhost`, `127.0.0.1`, `::1` and the
  addresses served (`HOSTNAME` when it is a specific address; for `0.0.0.0`
  or `::`, the LAN addresses `npm run host` would print, which leave out
  virtual interfaces such as a VM bridge when a physical one exists), and
  `BJCP_LAN_ORIGIN`'s address. It keeps up to 8 private addresses of the
  previous certificate (private, shared or link-local ranges, never a public
  one), so moving between two networks doesn't make a new one each time.
  Anyone who connects can read the addresses the certificate names.
- **When it is made again.** At a start where it has fewer than 30 days
  left, isn't valid yet by this computer's clock, doesn't name an address now
  served, lacks the serverAuth extended key usage, doesn't match its key, or
  can't be read (a missing or damaged file). Each new certificate makes every
  phone warn again, so the ready line says when it happened.
- **When the LAN address changes, restart the entry.** The certificate and
  the addresses served are settled at start.
- **The folder.** It belongs to the entry alone: it is created if missing
  and set to owner-only (0700) at every start, and `key.pem` and `cert.pem`
  there are replaced whenever a new certificate is made, so an operator's
  own pair would be overwritten. `key.pem` is 0600 (Windows ignores both
  modes). It must be a real folder of your own: a symlink, a folder another
  user owns, or (on macOS and Linux) one below a folder or symlink another
  user owns, or below a folder that group or others may write without the
  sticky bit, is refused (exit 24), since such a folder could be swapped
  between the check and the write. The check follows every symlink on the
  way, and refuses when it can't (a link it can't read, too many links). It
  reads mode bits only: an ACL that lets another account write a folder
  above (macOS `chmod +a`, or another account added in Finder's Get Info
  "Sharing & Permissions"; Linux POSIX ACLs) isn't seen, so never put the
  folder under one shared with another account by any means. On Linux, a
  umask of 002 makes the folders you create group-writable; the message then
  names the folder: run `chmod go-w '<folder>'`, or let the entry create the
  folders (it makes them 0700). Keep it under your own user data folder
  (e.g. `~/Library/Application Support/beer-mock-judge/tls`,
  `%LOCALAPPDATA%\beer-mock-judge\tls`), never under a shared or world-writable
  one such as `/tmp`. Two starts at once take turns through a `.lock` file
  there; a lock left by a crashed start is taken over, and one that can't be
  removed refuses after the 5 s wait, naming it. A `.lock`, `key.pem` or
  `cert.pem` that isn't a regular file (a FIFO, say) is never read: such a
  lock counts as held, and is taken over once over 10 minutes old, and such
  a key or certificate is replaced by a new pair. Just before Next starts, the
  entry first refuses (exit 25) a file named as a database, journal, WAL or
  backup anywhere in the bundle, or one in a folder Next serves to anyone
  without login, or in place of such a folder, that starts with a SQLite
  database, journal or WAL header, whatever its name (a hard link or a renamed
  copy counts), or a folder or file in the bundle it can't read: such a file
  may hold members' data, and the message says to move it, with the files
  named after it, out of the server folder and `BJCP_TLS_DIR`, never to delete
  it. Then it refuses (exit 24) while a folder Next serves without login (the
  bundle's `public/`, `.next/static/` or a legacy `static/`) holds a `*.pem` or
  `*.key` file or any symlink, is itself a symlink, or isn't a folder (a file
  in its place that 25's check has read and found no data header in): Next
  follows links there, and the build leaves none. It does so without
  `BJCP_TLS_DIR` too, since a link there could serve the database. A message
  about a link in such a folder says to delete the link alone: `rm` of the
  link's path with a trailing `/` deletes what it leads to on macOS and keeps
  the link. When `public/` or `.next/static/` is itself a link, the message
  says instead to move the server folder aside under another name, never to
  delete it, and copy it again (for the app, move it out of the app folder,
  then reinstall), since the build's folder must be there. The check runs
  once, just before Next starts: it isn't a boundary against anyone who can
  write the bundle folder, who could swap a served file for a link to `key.pem`
  at any time. Keep the bundle writable only by the account that runs it. Never
  copy, log, share or back up `key.pem`; a server without it makes a new pair.
  If `key.pem` may have been copied (a lost backup, Time Machine), delete the
  folder: the next start makes a new pair, and every phone warns again.
- **First contact.** A self-signed certificate protects the connection only
  if each person checks the fingerprint before passing the warning (see
  "보안 주의" under "모임에서 호스팅하기"). The desktop app must show the
  ready line's `tls.sha256` (#82); by hand, the entry prints it on stdout.

Started by hand, and checked from another computer on the same network:

```bash
DATABASE_URL="file:/absolute/path/beer-mock-judge.db" PORT=3000 HOSTNAME=0.0.0.0 \
  BJCP_TLS_DIR="$HOME/Library/Application Support/beer-mock-judge/tls" \
  node dist/server/server-entry.js
# prints: HTTPS 인증서 SHA-256 지문: AB:12:…   and the ready line

# On the server computer, the same fingerprint from the file:
openssl x509 -in "$HOME/Library/Application Support/beer-mock-judge/tls/cert.pem" -noout -fingerprint -sha256

# From a client that has a copy of cert.pem (never key.pem):
curl --cacert cert.pem https://<LAN address>:3000/   # the page
curl http://<LAN address>:3000/                      # Empty reply from server
```

**Logs.** The entry redacts invite codes from its output in-process. Node's
fatal-error printer and native writes bypass that, so a caller that keeps logs
pipes the child's stdout and stderr through `pipeRedacted`
(`src/lib/host/lan.ts`) as well.

### What it does on every start

Before the port opens, the entry:

1. Deletes expired pre-migration backups (see "Backup").
2. Applies the pending migrations from the bundle's `prisma/migrations`.
   - It uses its own runtime migrator, not the Prisma CLI, and records them in
     `_prisma_migrations` as `prisma migrate deploy` does, so
     `npx prisma migrate status` agrees.
   - Each migration runs in one transaction. One that fails is rolled back
     whole and retried at the next start.
   - Before migrating a non-empty database, it copies it next to itself as
     `<name>.backup-<UTC time>.db`. No migration runs until that copy is
     complete under its name.
3. Seeds the style reference (idempotent).
4. Rewrites the database file with only its live rows (`VACUUM`, #93), so
   rows deleted or changed earlier don't stay in its free space. An account
   deletion has the same done after it (see "Backup"); this retries one that
   failed or that a stop cut off, and clears what other deletes and edits
   left. It needs free disk space of about twice the file (SQLite's temporary
   copy, and a rollback journal as big as the file) and holds the database
   while it runs. Its time grows with the file: about 5 ms per MB on an Apple
   M1 Max, 3.7–4.0 s for a 750 MB file (one member's imported history at its
   byte bound). If it fails (a full disk), the start goes on, the summary line
   says so with SQLite's message, and the next start tries again. A stop asked
   for before it begins skips it (the next start runs it); one asked for while
   it runs waits for it.
5. Starts Next's standalone server in the same process.

It refuses the database (exit 21) when the database:

- is a file SQLite opened in the bundle or in `BJCP_TLS_DIR`, or the folder its
  backups go to is there, or either can't be resolved (checked right after the
  open, before anything is migrated; a first start leaves an empty file; see
  `DATABASE_URL` above);
- records a failed migration;
- records a migration this build doesn't know (a newer app's database);
- has tables but no migration history;
- already holds rows that break a foreign key;
- can't be copied (e.g. the disk is full), or the copy can't be given its name
  (exit 22 instead when another program holds the copy);
- has a migration fail. The message says whether any migration was applied and
  names the copy if one is kept.

### Bundle contents

The bundle (about 57 MB) holds:

- Next's standalone output, without the image optimizer (`/_next/image`
  answers 404; the app uses no `next/image`), `sharp` or `typescript`;
- `.next/static`, and `public` when the repository has one (it has none since #108);
- `prisma/migrations`;
- the Prisma query engine for the platform and CPU it was built on, so build it
  on each target platform and CPU.

The build fails if a database or backup file (`*.db`, `-journal`, `-wal`,
`-shm`, `.backup-*`), a `*.pem` or `*.key` file (each install makes its own
TLS key, outside the bundle), or any symlink ends up in it. Next's standalone
output has none, and once the bundle is copied a link may lead somewhere else:
out of it, nowhere, to the build machine's absolute path, or out and back in by
the bundle folder's name. The entry refuses such a data file found there at
start too (exit 25), and a hard link or a renamed copy of a database in a
folder Next serves.

`npm run build`, `npm start` and `npm run dev` are unaffected. Both builds
write `.next/`, so `npm start` serves whichever ran last. A migration must stay
within what the runtime migrator supports: see
`.claude/pm/knowledge/invariants/db.md`.

## Backup

A whole-server backup is a copy of the SQLite database file (`prisma/dev.db`
with the example `DATABASE_URL`, or whatever file `DATABASE_URL` names). Stop
the server first, or use `sqlite3 <file> ".backup <copy>"` so the copy is
consistent. The desktop app has its own: 백업 만들기 in its menu writes a
`VACUUM INTO` copy to a folder the operator picks, and refuses a folder that
looks synced to a cloud service (desktop/src/backup.ts). A copy made with
another tool into a synced folder or a cloud backup is the operator's own
entrustment (위탁) or transfer abroad (국외 이전) under /privacy §4. `npm run
host` and the standalone bundle have no backup feature.

A file copy and `.backup` also copy the file's free space, which can hold the
bytes of rows deleted or changed since the last `VACUUM`. An account deletion
overwrites what it deletes as it commits, and the server then VACUUMs the file:
right after the deletion, or a minute after the previous VACUUM ended, so that
deletions in quick succession share one (#93). The standalone server VACUUMs
at every start too. Bytes stay there after a VACUUM that failed or that a stop
cut off, from deletes and edits since the last one, and from rows deleted
before #93 on a server that hasn't VACUUMed since (`npm run host` and
`npm start` VACUUM only after an account deletion). This assumes SQLite's
default rollback journal, which Prisma's engine uses (`journal_mode=delete`;
nothing in the app turns on WAL). In a database switched to WAL by hand, a
write goes to the `-wal` file first, and the old bytes stay in the main file
until a checkpoint copies the change over. `sqlite3 <file> "VACUUM INTO
'<copy>'"` writes the live rows only, as the pre-migration copies below and the
desktop app's backup do; the target must not exist yet.

An account deletion needs free disk space of about the member's own data:
overwriting what it deletes journals every page it frees first. For one member
at the imported history's byte bound (a 750 MB file) the rollback journal grew
to 752 MB and the deletion took 3.2–5.8 s, against 54 MB and about 1 s without
overwriting (Apple M1 Max). When the disk is too full for that, or the
deletion outlasts its 30 s timeout, it is rolled back and runs once more
without overwriting, so the member can still leave; the VACUUM after it
removes the bytes, and needs about twice what is left in the file (its
journal holds only the pages it keeps: 15 MB, not 160 MB, after deleting a
member who held most of a 160 MB file).

The standalone server copies the database before it applies migrations (above).

- **Which copies are kept.** Only the newest copy is kept. It is deleted at the
  first start 14 days or more after the time in its name, so a server that
  isn't started keeps it longer. Deleting is best effort: a copy another
  program holds open (on Windows) goes at a later start.
- **When the clock was wrong.** The 14 days run from the time in the copy's
  name, by the computer's clock at each start. A copy whose name's time is up
  to a day ahead of the clock isn't deleted for that (the clock may have been
  set back since). A copy dated further ahead is deleted at a start that sees
  it so far ahead. So a copy can outlast 14 days of real time by as much as
  the clock that stamped it was ahead of the clock at the start that deletes
  it, whether the clock ran ahead when the copy was made or was set back
  since: about 15 days after a one-day step back, and longer if the clock ran
  further ahead and no start came before the corrected clock was within a day
  of the copy's time.
- **When a copy is dropped at once.** A start that applies nothing deletes its
  own copy again, because the database is unchanged. After a storage error (an
  I/O error, a full disk, a corrupt file) the copy is kept even then, since it
  may be the only good one.
- **What a copy holds.** Each copy holds every member's data as it was, including
  accounts deleted since.
- **Not the certificate.** Leave the `BJCP_TLS_DIR` folder out of any backup:
  `key.pem` is the certificate's private key. A server without it makes a new
  certificate at its next start.

To roll back to such a copy:

1. Stop the server.
2. Delete `<file>-journal` beside the database file, and `<file>-wal` and
   `<file>-shm` if present. Otherwise SQLite may apply a leftover journal to the
   restored file.
3. Check that the copy the start message named is not empty and opens, e.g.
   `sqlite3 <copy> "PRAGMA integrity_check"` prints `ok`.
4. Put the copy in the database file's place.

Restoring brings the database back exactly as it was before that update:

- accounts deleted since then come back, with their records and login sessions;
- everything recorded since is lost.

So restore a copy only to undo that update.

Each user can also export their own judging history from `/history` (a JSON
file to import on another server, and a CSV for spreadsheets) and import such
a file there. The JSON file names the server it came from by the random id in
the `InstanceMeta` table, which a copied database keeps: a copy run as a
second server would skip imports of the first one's sessions, so give a new
server a fresh database rather than a copy. After restoring a server from an
older copy, importing a newer export there brings back the sessions whose rooms
the copy lacks (a session is skipped only while its room is still there,
finished, with you in it). A large history exports in several files (`/history/export`, "이전
기록 이어서 받기"); import each of them.

## Quality gate

```bash
npm run lint && npm run typecheck && npm test && npm run build
```

## 라이선스

이 저장소의 코드는 [MIT 라이선스](LICENSE)를 따릅니다(Copyright (c) 2026 MagicaQuartet).

- 앱이 쓰는 BJCP 2021 스타일의 번호와 이름은 [BJCP](https://www.bjcp.org)의 자료이며, MIT 라이선스는 이 자료에 적용되지 않습니다. 이 자료를 가져다 쓰는 사람은 BJCP가 정한 조건([BJCP FAQ](https://www.bjcp.org/faq/i-want-to-use-your-style-guidelines-can-i/))을 따로 지켜야 합니다.
- 이 앱은 BJCP 스타일 양식을 참고한 비공식 서비스이며 BJCP와 무관합니다.
- 데스크톱 앱에 함께 들어 있는 오픈소스 소프트웨어의 라이선스는 메뉴의 '맥주 모의 심사 정보'에서 '오픈소스 라이선스' 버튼을 누르면 볼 수 있습니다. 같은 파일(`THIRD_PARTY_NOTICES.txt`)의 첫 항목에 이 앱 자체의 MIT 라이선스 원문도 들어 있습니다.
