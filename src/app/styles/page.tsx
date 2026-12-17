import type { Metadata } from "next";
import { db } from "@/lib/db";
import { BJCP_GUIDELINES_URL, bjcpStyleUrl } from "@/lib/styles/bjcp2021";
import { groupByCategory, listStyles } from "@/lib/styles/db";

export const metadata: Metadata = { title: "스타일 목록" };

export default async function StylesPage() {
  const styles = await listStyles(db);
  if (styles.length === 0) {
    console.warn("Style table is empty; run `npm run db:seed` after migrating.");
  }
  const categories = groupByCategory(styles);

  return (
    <div className="mx-auto w-full max-w-xl">
      <h1 className="text-2xl font-bold">BJCP 2021 스타일 목록</h1>
      <p className="mt-2 text-sm text-black/70 dark:text-white/70">
        카테고리 번호와 스타일 이름만 제공합니다. 스타일 설명은 각 항목을 눌러
        bjcp.org에서 확인하세요.{" "}
        <a
          href={BJCP_GUIDELINES_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="underline underline-offset-2"
        >
          전체 가이드라인
        </a>
      </p>
      <p className="mt-1 text-xs text-black/60 dark:text-white/60">
        출처:{" "}
        <a
          href={BJCP_GUIDELINES_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="underline underline-offset-2"
        >
          BJCP 2021 Beer Style Guidelines
        </a>
        , Copyright © 2021 Beer Judge Certification Program, Inc.
      </p>

      {categories.length === 0 ? (
        <p className="mt-8 text-center text-sm text-black/60 dark:text-white/60">
          스타일 데이터가 아직 준비되지 않았습니다.
        </p>
      ) : (
        <div className="mt-6 space-y-6">
          {categories.map((category) => (
            <section key={category.number} aria-labelledby={`category-${category.number}`}>
              <h2 id={`category-${category.number}`} className="text-base font-semibold">
                {category.number}. {category.name}
              </h2>
              <ul className="mt-1 divide-y divide-black/10 dark:divide-white/15">
                {category.styles.map((style) => (
                  <li key={style.id}>
                    <a
                      href={bjcpStyleUrl(style)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-baseline gap-3 py-2"
                    >
                      <span className="w-10 shrink-0 font-mono text-sm text-black/60 dark:text-white/60">
                        {style.id}
                      </span>
                      <span className="break-words">{style.name}</span>
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
