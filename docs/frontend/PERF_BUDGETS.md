# Frontend Performance & Accessibility Budgets

Measured locally against `next start` production build (`@lhci/cli@0.17.0`, `--numberOfRuns=1`, 2026-12-10).
Config: [`output_apps/enterprise_hub/frontend/lighthouserc.json`](../../output_apps/enterprise_hub/frontend/lighthouserc.json).

## Global Budgets (`lighthouserc.json`)

- **Performance:** `>= 0.80`
- **Accessibility:** `>= 0.95`
- **SEO:** `>= 0.95`
- **Largest Contentful Paint (LCP):** `<= 2500 ms`
- **Cumulative Layout Shift (CLS):** `<= 0.10`
- **Total JS transfer size (`resource-summary:script:size`):** `<= 264,095 B` (measured peak `240,086 B` on `/` + 10% headroom)

## Measured Baseline by Route

| Route | Host | Performance (current / budget) | Accessibility (current / budget) | SEO (current / budget) | LCP (current / budget) | CLS (current / budget) | Script Transfer (current / budget) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `/` | `roxira.ir` | `0.70` / `>= 0.80` | `0.95` / `>= 0.95` | `1.00` / `>= 0.95` | `1250 ms` / `<= 2500 ms` | `0.0000` / `<= 0.10` | `240,086 B` / `<= 264,095 B` |
| `/about` | `ghazihoushmand.ir` | `0.66` / `>= 0.80` | `0.94` / `>= 0.95` | `1.00` / `>= 0.95` | `2005 ms` / `<= 2500 ms` | `0.0000` / `<= 0.10` | `224,008 B` / `<= 264,095 B` |
| `/contact` | `roxira.ir` | `0.99` / `>= 0.80` | `0.94` / `>= 0.95` | `1.00` / `>= 0.95` | `1066 ms` / `<= 2500 ms` | `0.0000` / `<= 0.10` | `221,443 B` / `<= 264,095 B` |
| `/services` | `ghazihoushmand.ir` | `0.93` / `>= 0.80` | `0.95` / `>= 0.95` | `1.00` / `>= 0.95` | `2125 ms` / `<= 2500 ms` | `0.0000` / `<= 0.10` | `230,594 B` / `<= 264,095 B` |
| `/plans` | `ghazihoushmand.ir` | `1.00` / `>= 0.80` | `0.92` / `>= 0.95` | `1.00` / `>= 0.95` | `625 ms` / `<= 2500 ms` | `0.0000` / `<= 0.10` | `228,817 B` / `<= 264,095 B` |
| `/privacy` | `roxira.ir` | `1.00` / `>= 0.80` | `0.96` / `>= 0.95` | `1.00` / `>= 0.95` | `1210 ms` / `<= 2500 ms` | `0.0000` / `<= 0.10` | `220,461 B` / `<= 264,095 B` |
| `/terms` | `roxira.ir` | `1.00` / `>= 0.80` | `0.96` / `>= 0.95` | `1.00` / `>= 0.95` | `1058 ms` / `<= 2500 ms` | `0.0000` / `<= 0.10` | `220,461 B` / `<= 264,095 B` |
| `/en` | `roxira.net` | `0.98` / `>= 0.80` | `0.91` / `>= 0.95` | `1.00` / `>= 0.95` | `1084 ms` / `<= 2500 ms` | `0.0000` / `<= 0.10` | `232,863 B` / `<= 264,095 B` |
