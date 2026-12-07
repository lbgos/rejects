import { createFileRoute } from "@tanstack/react-router";
import { AutomationsScreen } from "../automations/AutomationsScreen";
import { EnvironmentConnecting } from "../bots/EnvironmentConnecting";
import { SidebarInset } from "../components/ui/sidebar";
import { usePrimaryEnvironmentId } from "../state/environments";

export const Route = createFileRoute("/_chat/automations")({
  validateSearch: (search: Record<string, unknown>): { id?: string } =>
    typeof search.id === "string" ? { id: search.id } : {},
  component: AutomationsRoute,
});

function AutomationsRoute() {
  const environmentId = usePrimaryEnvironmentId();
  const { id } = Route.useSearch();
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      {environmentId ? (
        <AutomationsScreen environmentId={environmentId} selectedId={id ?? null} />
      ) : (
        <EnvironmentConnecting />
      )}
    </SidebarInset>
  );
}
