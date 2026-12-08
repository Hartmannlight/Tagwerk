import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  redirect,
} from "@tanstack/react-router";
import type { QueryClient } from "@tanstack/react-query";
import { ApiError, get, type Me, type Page, type Printer } from "./lib/api.ts";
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
import { KioskPage } from "./pages/Kiosk.tsx";
import { StatsPage } from "./pages/Stats.tsx";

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

async function signedIn(qc: QueryClient): Promise<Me> {
  if ((await setupStatus(qc)).needsSetup) throw redirect({ to: "/setup" });
  try {
    return await qc.fetchQuery({ queryKey: ["me"], queryFn: () => get<Me>("/auth/me"), staleTime: 60_000 });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) throw redirect({ to: "/login" });
    throw e;
  }
}

const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "app",
  beforeLoad: async ({ context }) => {
    const me = await signedIn(context.qc);
    // kiosk accounts only ever see the kiosk view (D-172): first released printer
    if (me.user.role === "kiosk") {
      const printers = await get<Page<Printer>>("/printers").catch(() => null);
      throw redirect({ to: "/kiosk/$printerId", params: { printerId: printers?.items[0]?.id ?? "none" } });
    }
    return { me };
  },
  component: Shell,
});

/** kiosk view (spec 10.10): outside the shell, no navigation */
const kioskRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/kiosk/$printerId",
  beforeLoad: async ({ context }) => ({ me: await signedIn(context.qc) }),
  component: function KioskRoute() {
    const { printerId } = kioskRoute.useParams();
    return <KioskPage key={printerId} printerId={printerId} />;
  },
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
const statsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/stats",
  beforeLoad: ({ context }: { context: { me?: Me } }) => {
    if (!context.me?.permissions.includes("stats:read")) throw redirect({ to: "/" });
  },
  component: StatsPage,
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
  kioskRoute,
  appRoute.addChildren([quickRoute, jobsRoute, printersRoute, nodesRoute, integrationsRoute, systemRoute, statsRoute, templatesRoute, templateRoute, designerNewRoute, designerRoute]),
]);

export const router = createRouter({ routeTree, context: { qc: undefined! }, defaultPreload: "intent" });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
