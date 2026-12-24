import { createRoot } from "react-dom/client";
import { App } from "../../src/renderer/App";
import { createVisualFixture } from "./fixtures";
import { createVisualElectronApi } from "./mock-electron-api";
import "../../src/renderer/theme.css";
import "../../src/renderer/styles.css";

const fixture = createVisualFixture("dense");
const session = fixture.snapshot.session;
const basePackage = Object.values(session.packages)[0];
const baseItem = Object.values(session.items)[0];
session.packages = {};
session.items = {};
session.packageOrder = [];
fixture.snapshot.settings.autoUpdateCheck = false;
fixture.snapshot.settings.collapseNewPackages = false;
for (let i = 0; i < 12; i++) {
  const id = `probe-${String(i).padStart(2, "0")}`;
  const itemIds = Array.from({ length: 14 }, (_, index) => `${id}-item-${String(index).padStart(2, "0")}`);
  session.packageOrder.push(id);
  session.packages[id] = { ...basePackage, id, name: `Paket ${String(i).padStart(2, "0")} Dokumentation Staffel 01`, itemIds };
  for (const itemId of itemIds) session.items[itemId] = { ...baseItem, id: itemId, packageId: id, fileName: `${itemId}.rar` };
}
window.rd = createVisualElectronApi(fixture);
createRoot(document.getElementById("root")!).render(<App />);
