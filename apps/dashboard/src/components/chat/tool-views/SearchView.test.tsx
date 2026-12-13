import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { SearchView, isSearch } from "./SearchView";

describe("SearchView UI contract", () => {
  it("renders clean search titles and snippets with zero untrusted_web_content tags", () => {
    const payload = {
      query: "btc etf",
      backend: "duckduckgo",
      status: "ok",
      results: [
        {
          title: "Bitcoin ETF Inflows Hit Record",
          url: "https://news.example/btc-etf",
          snippet: "Institutional demand surged this week.",
          published_at: "2026-07-28T10:00:00Z",
        },
        {
          title: "Secondary Update",
          url: "https://news.example/secondary",
          snippet: "",
        },
      ],
    };

    expect(isSearch(payload)).toBe(true);
    const html = renderToStaticMarkup(createElement(SearchView, { s: payload }));

    expect(html).toContain("Bitcoin ETF Inflows Hit Record");
    expect(html).toContain("Institutional demand surged this week.");
    expect(html).toContain("news.example");
    expect(html).toContain("2026-07-28");
    expect(html).not.toContain("<untrusted_web_content");
    expect(html).not.toContain("</untrusted_web_content");
    expect(html).not.toContain("&lt;untrusted_web_content");
  });

  it("does not accept empty result arrays and degrades dangerous non-http links to plain text", () => {
    expect(isSearch({ query: "btc", backend: "duckduckgo", results: [] })).toBe(false);

    const html = renderToStaticMarkup(
      createElement(SearchView, {
        s: {
          results: [
            {
              title: "Malicious Link Entry",
              url: "javascript:alert(1)",
              snippet: "",
            },
          ],
        },
      }),
    );

    expect(html).toContain("Malicious Link Entry");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("<p");
    expect(html).not.toContain("<untrusted_web_content");
  });
});
