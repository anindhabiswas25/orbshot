// Routes (ORB-UX-001 §3). Every route supports refresh and deep links (the
// dev/preview servers fall back to index.html). One Controller per page
// load; it lives outside React state so the board and sockets survive
// navigation.
import { useEffect, useMemo } from "react";
import { BrowserRouter, Route, Routes, useLocation } from "react-router";
import type { ReactNode } from "react";
import { Ctx } from "./context.tsx";
import { Controller } from "../data/controller.ts";
import { selectDeployment } from "../config/deployments.ts";
import { BootBanner, Footer, Header } from "../components/Chrome.tsx";
import { Landing } from "../routes/Landing.tsx";
import { Play } from "../routes/Play.tsx";
import { ProofPage, RoundPage } from "../routes/Round.tsx";
import { Activity, HowItWorks, NotFound, Recovery, Status } from "../routes/Info.tsx";

let singleton: Controller | null = null;
function controller(): Controller {
  if (!singleton) {
    singleton = new Controller(selectDeployment(import.meta.env.VITE_ORB_DEPLOYMENT as string | undefined));
    void singleton.start();
  }
  return singleton;
}

function FocusOnNavigate() {
  const loc = useLocation();
  useEffect(() => {
    // Move focus to the page heading after navigation (screen readers, keyboard).
    const h = document.querySelector("main h1, main .phase-name") as HTMLElement | null;
    if (h && document.activeElement === document.body) {
      h.setAttribute("tabindex", "-1");
      h.focus({ preventScroll: true });
    }
  }, [loc.pathname]);
  return null;
}

export function App() {
  const c = useMemo(controller, []);
  return <AppShell controller={c} router={(children) => <BrowserRouter>{children}</BrowserRouter>} />;
}

/** Layout and routes; the router is injected (browser history in the app, memory history in fixture tests). */
export function AppShell({ controller: c, router }: { controller: Controller; router: (children: ReactNode) => ReactNode }) {
  return (
    <Ctx.Provider value={c}>
      {router(
        <>
          <a href="#main" className="sr-only">Skip to content</a>
          <Header />
          <BootBanner />
          <main id="main">
            <FocusOnNavigate />
            <Routes>
              <Route path="/" element={<Landing />} />
              <Route path="/play" element={<Play />} />
              <Route path="/rounds/:id" element={<RoundPage />} />
              <Route path="/rounds/:id/proof" element={<ProofPage />} />
              <Route path="/activity" element={<Activity />} />
              <Route path="/recovery" element={<Recovery />} />
              <Route path="/status" element={<Status />} />
              <Route path="/how-it-works" element={<HowItWorks />} />
              <Route path="*" element={<NotFound />} />
            </Routes>
          </main>
          <Footer />
        </>,
      )}
    </Ctx.Provider>
  );
}
