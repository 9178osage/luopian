import { createRootRoute, HeadContent, Outlet, Scripts } from "@tanstack/react-router";

import { LocaleProvider } from "@/components/locale-provider";
import { copy, parseLocale } from "@/lib/i18n";
import appCss from "../styles.css?url";

export const Route = createRootRoute({
  validateSearch: (search: Record<string, unknown>) => ({
    locale: parseLocale(search.locale),
  }),
  head: ({ match }) => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: copy(parseLocale(match.search.locale)).title },
      {
        name: "description",
        content: "贴上 YouTube 或哔哩哔哩视频链接，保存为 MP4 或 MP3。",
      },
      { name: "theme-color", content: "#11131a" },
    ],
    links: [
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      { rel: "stylesheet", href: appCss },
    ],
  }),
  component: RootDocument,
});

function RootDocument() {
  const { locale } = Route.useSearch();
  return (
    <html lang={locale === "en" ? "en" : "zh-Hans"} suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body>
        <LocaleProvider initialLocale={locale}>
          <Outlet />
        </LocaleProvider>
        <Scripts />
      </body>
    </html>
  );
}
