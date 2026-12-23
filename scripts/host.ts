// `npm run host` (#40): serve the app to phones on the same Wi-Fi.
//
// A thin wrapper; the decisions live in src/lib/host/lan.ts. It runs
// `next dev` bound to 0.0.0.0, because `next start` by default (without
// `BJCP_LAN_HTTP=1`) sets a Secure session cookie that browsers drop over
// plain-HTTP LAN (gotchas/nextjs/dev-and-lan.md); switching to a production
// build is a follow-up (decisions.md 2026-12-11). It prints the base URL and
// its QR code. The server's output passes through
// `pipeRedacted`, since `next dev` logs request paths and an invite code is a
// bearer secret (src/lib/rooms/invite.ts). The LAN URL is handed to the app as
// BJCP_LAN_ORIGIN, so a head who opens the room on localhost still gets an
// invite QR that phones can reach (src/lib/request-origin.ts).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { config } from "dotenv";
import QRCode from "qrcode";
import { prismaSchemaDir } from "@/lib/database-url";
import {
  childEnv,
  forwardStopSignals,
  HOST_USAGE,
  hostUrls,
  parseHostOptions,
  pipeRedacted,
  portIsFree,
  preflightDatabaseFile,
  preflightProblem,
  startupBanner,
  stylesProblem,
} from "@/lib/host/lan";

async function countStyles(): Promise<number | null> {
  // Imported only after the preflight saw the generated client.
  const { db } = await import("@/lib/db");
  try {
    return await db.style.count();
  } catch {
    return null;
  } finally {
    await db.$disconnect();
  }
}

async function main(): Promise<number> {
  const root = process.cwd();
  const envFile = path.join(root, ".env");
  config({ path: envFile, quiet: true });

  const options = parseHostOptions(process.argv.slice(2), process.env);
  if ("error" in options) {
    process.stderr.write(`${options.error}\n\n${HOST_USAGE}`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(HOST_USAGE);
    return 0;
  }

  const databaseUrl = process.env.DATABASE_URL;
  const problem =
    preflightProblem({
      hasEnvFile: existsSync(envFile),
      databaseUrl,
      hasPrismaClient: existsSync(path.join(root, "src", "generated", "prisma")),
      databaseFile: preflightDatabaseFile(databaseUrl, prismaSchemaDir(root)),
      fileExists: existsSync,
    }) ?? stylesProblem(await countStyles());
  if (problem) {
    process.stderr.write(`${problem}\n`);
    return 1;
  }

  if (!(await portIsFree(options.port))) {
    process.stderr.write(
      `포트 ${options.port}을(를) 이미 다른 프로그램이 쓰고 있습니다. 그 프로그램을 끄거나 --port로 다른 포트를 지정해 주세요.\n`,
    );
    return 1;
  }

  const urls = hostUrls(options, networkInterfaces());
  const qr = urls.length > 0 ? await QRCode.toString(urls[0], { type: "terminal", small: true }) : null;
  process.stdout.write(startupBanner(urls, qr, options.port));

  const nextBin = path.join(root, "node_modules", "next", "dist", "bin", "next");
  const child = spawn(process.execPath, [nextBin, "dev", "-H", "0.0.0.0", "-p", String(options.port)], {
    cwd: root,
    env: childEnv(urls, process.env, Boolean(process.stdout.isTTY)),
    stdio: ["inherit", "pipe", "pipe"],
  });
  const output = pipeRedacted(
    child,
    (text) => process.stdout.write(text),
    (text) => process.stderr.write(text),
  );

  const stop = forwardStopSignals(process, child);
  return new Promise((resolve) => {
    child.on("close", (code, signal) => {
      output.flush();
      const exitCode = stop.exitCode(code, signal);
      if (exitCode !== 0) process.stderr.write("서버가 예기치 않게 종료되었습니다. 위의 로그를 확인해 주세요.\n");
      resolve(exitCode);
    });
  });
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
