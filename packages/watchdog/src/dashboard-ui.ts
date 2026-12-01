import { renderDashboardClient } from "./dashboard-ui-client.ts";
import { renderDashboardShell } from "./dashboard-ui-shell.ts";
import { renderDashboardStyles } from "./dashboard-ui-styles.ts";

export function renderDashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>pi-phoenix · Watchdog Dashboard</title>
    <style>
${renderDashboardStyles()}
    </style>
  </head>
  <body>
${renderDashboardShell()}
    <script>
${renderDashboardClient()}
    </script>
  </body>
</html>`;
}
