import { useLocale } from "@/components/locale-provider";
import { copy } from "@/lib/i18n";
import { cn } from "@/lib/cn";

/** The 中文 / EN switch shared by the desktop studio and the web page. */
export function LanguageToggle({ className }: { className?: string }) {
  const { locale, setLocale } = useLocale();
  return (
    <div
      className={cn("flex rounded-sm border border-line p-0.5", className)}
      role="group"
      aria-label={copy(locale).language}
    >
      {(["zh", "en"] as const).map((value) => (
        <button
          key={value}
          type="button"
          aria-pressed={locale === value}
          className={cn(
            "min-h-9 min-w-10 rounded-[0.35rem] px-2 text-xs focus-visible:outline-2 focus-visible:outline-accent",
            locale === value ? "bg-subtle text-fg" : "text-muted",
          )}
          onClick={() => setLocale(value)}
        >
          {value === "zh" ? "中文" : "EN"}
        </button>
      ))}
    </div>
  );
}
