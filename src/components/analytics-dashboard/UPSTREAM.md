# ObsidianUI Upstream Attribution

- **Source Repository:** https://github.com/Atharvsinh-codez/ObsidianUI
- **Upstream Commit Revision:** `e5d8c723ba9f629e2bb4b888aaebc049423619f5` (`2026-12-15T18:57:58+05:30`)
- **License:** MIT (`Copyright (c) 2026 ObsidianUI`) — full text retained in [LICENSE](./LICENSE).

## Reused Upstream Files & Vayu Adaptations

1. `src/components/block/dashboard-shell.tsx` and `src/components/block/dashboard-shell.css`
   - Directly reused from upstream `dashboard-shell` registry block.
   - Adapted Radix imports to Vayu's `radix-ui` package entry, added desktop sidebar collapse toggle (`collapsed` / `defaultCollapsed` / `onCollapsedChange` with `PanelIcon`), added `sidebarAddon` slot for Vayu's Roster-style active video editor rows, and tuned light desktop tokens (`248px` default sidebar, rounded white main canvas).
2. `src/components/block/analytics-dashboard.css`
   - Directly reused from upstream `analytics-dashboard` registry block for Overview page typography, KPI stat cards, sparklines, 60/40 chart + leaderboard grid, segmented controls, attention rows, tooltips, container queries, and reduced-motion rules, plus scoped rules for Vayu's 9:16 creative gallery and dual Revenue vs Ad Spend bars.
3. `src/components/analytics-dashboard/number-animation.tsx` and `src/components/analytics-dashboard/number-animation.module.css`
   - Retained with the upstream Digits helper. Vayu renders KPI values as plain text to prevent wrapping during animation and duplicate announcements.
4. `src/components/analytics-dashboard/icons.tsx` and `src/components/analytics-dashboard/ui.tsx`
   - Directly reused from upstream `analytics-dashboard` registry block (`PanelIcon`, `HomeIcon`, `LayersIcon`, `SettingsIcon`, `ClockIcon`, `TrendIcon`, `ArrowRightIcon`, `CheckIcon`, `Digits`, `Segmented`, `Sparkline`, `Switch`, `Avatar`, `formatCount`), removing demo pull-request coupling and adding initials fallback + workspace-scoped avatar URL safety.
