import { lazy, Suspense, useEffect, useState } from "react";

const Launcher = lazy(() => import("./components/Launcher"));
const Composer = lazy(() => import("./components/Composer"));
const Widget = lazy(() => import("./components/Widget"));

type WindowKind = "launcher" | "widget" | "composer" | "browser";

function detectKind(): Promise<WindowKind> {
  if (new URLSearchParams(window.location.search).get("qiling") === "widget") {
    return Promise.resolve("widget");
  }
  return import("@tauri-apps/api/window")
    .then(({ getCurrentWindow }) =>
      getCurrentWindow().label === "composer" ? "composer" : getCurrentWindow().label === "widget" ? "widget" : "launcher",
    )
    .catch(() => "browser");
}

export default function App() {
  const [kind, setKind] = useState<WindowKind | null>(null);

  useEffect(() => {
    let cancelled = false;
    void detectKind().then((k) => {
      if (!cancelled) setKind(k);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (kind === null) {
    return <div className="boot">栖灵启动中…</div>;
  }

  return (
    <Suspense fallback={<div className="boot">加载中…</div>}>
      {kind === "composer" ? <Composer /> : kind === "widget" ? <Widget /> : <Launcher />}
    </Suspense>
  );
}
