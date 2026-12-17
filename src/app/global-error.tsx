"use client";

// Replaces the root layout when it fails, so it renders its own <html>/<body>.
export default function GlobalError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="ko">
      <body
        style={{
          margin: 0,
          padding: "3rem 1rem",
          textAlign: "center",
          fontFamily: 'system-ui, -apple-system, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif',
        }}
      >
        <h1 style={{ fontSize: "1.5rem" }}>문제가 발생했습니다</h1>
        <p>잠시 후 다시 시도해 주세요.</p>
        <button type="button" onClick={reset} style={{ padding: "0.5rem 1rem", fontSize: "1rem" }}>
          다시 시도
        </button>
      </body>
    </html>
  );
}
