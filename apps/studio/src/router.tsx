import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  redirect,
} from "@tanstack/react-router";
import type { QueryClient } from "@tanstack/react-query";
import { ApiError, get, type Me } from "./lib/api.ts";
import { Shell } from "./components/Shell.tsx";
import { SetupPage } from "./pages/Setup.tsx";
import { LoginPage } from "./pages/Login.tsx";
import { QuickPrintPage } from "./pages/QuickPrint.tsx";
import { JobsPage } from "./pages/Jobs.tsx";
import { PrintersPage } from "./pages/Printers.tsx";
import { NodesPage } from "./pages/Nodes.tsx";
import { IntegrationsPage } from "./pages/Integrations.tsx";
import { SystemPage } from "./pages/System.tsx";
import { TemplateDetailPage, TemplatesPage } from "./pages/Templates.tsx";
import { DesignerPage } from "./designer/Designer.tsx";

interface Ctx {
  qc: QueryClient;
}

const rootRoute = createRootRouteWithContext<Ctx>()({ component: Outlet });

const setupStatus = (qc: QueryClient) =>
  qc.fetchQuery({
    queryKey: ["setup"],
    queryFn: () => get<{ needsSetup: boolean; hubName: string }>("/setup/status"),
    staleTime: 5_000,
  });

const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/setup",
  beforeLoad: async ({ context }) => {
    if (!(await setupStatus(context.qc)).needsSetup) throw redirect({ to: "/" });
  },
  component: SetupPage,
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  beforeLoad: async ({ context }) => {
    if ((await setupStatus(context.qc)).needsSetup) throw redirect({ to: "/setup" });
  },
  component: LoginPage,
});

const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "app",
  beforeLoad: async ({ context }) => {
    if ((await setupStatus(context.qc)).needsSetup) throw redirect({ to: "/setup" });
    try {
      const me = await context.qc.fetchQuery({
        queryKey: ["me"],
        queryFn: () => get<Me>("/auth/me"),
        staleTime: 60_000,
      });
      return { me };
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) throw redirect({ to: "/login" });
      throw e;
    }
  },
  component: Shell,
});

const quickRoute = createRoute({ getParentRoute: () => appRoute, path: "/", component: QuickPrintPage });
const jobsRoute = createRoute({ getParentRoute: () => appRoute, path: "/jobs", component: JobsPage });
const printersRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/printers",
  component: PrintersPage,
});
const nodesRoute = createRoute({ getParentRoute: () => appRoute, path: "/nodes", component: NodesPage });
const integrationsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/integrations",
  beforeLoad: ({ context }: { context: { me?: Me } }) => {
    if (!context.me?.permissions.includes("admin")) throw redirect({ to: "/" });
  },
  component: IntegrationsPage,
});
const systemRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/system",
  beforeLoad: ({ context }: { context: { me?: Me } }) => {
    if (!context.me?.permissions.includes("admin")) throw redirect({ to: "/" });
  },
  component: SystemPage,
});
const templatesRoute = createRoute({ getParentRoute: () => appRoute, path: "/templates", component: TemplatesPage });
const templateRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/templates/$id",
  component: function TemplateRoute() {
    const { id } = templateRoute.useParams();
    return <TemplateDetailPage key={id} id={id} />;
  },
});
/** designer: roles designer and admin (spec 10.1) */
const canDesign = ({ context }: { context: { me?: Me } }) => {
  if (!context.me?.permissions.includes("templates:write")) throw redirect({ to: "/templates" });
};
const designerNewRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/designer/new",
  beforeLoad: canDesign,
  component: () => <DesignerPage key="new" templateId={null} />,
});
const designerRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/designer/$id",
  beforeLoad: canDesign,
  component: function DesignerRoute() {
    const { id } = designerRoute.useParams();
    return <DesignerPage key={id} templateId={id} />;
  },
});

const routeTree = rootRoute.addChildren([
  setupRoute,
  loginRoute,
  appRoute.addChildren([quickRoute, jobsRoute, printersRoute, nodesRoute, integrationsRoute, systemRoute, templatesRoute, templateRoute, designerNewRoute, designerRoute]),
]);

export const router = createRouter({ routeTree, context: { qc: undefined! }, defaultPreload: "intent" });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
