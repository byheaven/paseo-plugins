import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { MANIFEST_FILE } from "../shared/design";
import * as store from "../server/store";
import { git, put } from "./living-sync-git-fixture";
import { SLUG, page, pngOf, staleIds, useLivingSyncFixture } from "./living-sync-fixture";

const fixture = useLivingSyncFixture();

async function trackWithOverview(watchPaths: string[], reflectedCommit: string): Promise<void> {
  const { readDesign, repoDir, storageRoot } = fixture();
  await git(repoDir, "pull", "--ff-only", "origin", "main");
  const manifest = await readDesign();
  await put(path.join(storageRoot, SLUG), "overview.html", page("Overview"));
  await store.writeManifest(storageRoot, SLUG, {
    ...manifest,
    artboards: [...manifest.artboards, { id: "overview", title: "Overview", file: "overview.html", width: 390 }],
    living: { watchPaths, reflectedCommit },
  });
}

describe("artboards follow their own code without being told", () => {
  test("opening a design that shares one list only marks the artboard whose code changed, and saves nothing", async () => {
    const { repoDir, agents, pushUpstream, read, open } = fixture();
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await git(repoDir, "fetch", "origin", "main");
    const before = await read(MANIFEST_FILE);
    expect(staleIds(await open())).toEqual(["profile"]);
    expect(await read(MANIFEST_FILE)).toBe(before);
    expect(agents.size).toBe(0);
  });

  test("a design that follows the whole source folder still tells its screens apart", async () => {
    const { repoDir, storageRoot, pushUpstream, readDesign, open } = fixture();
    const upstream = await pushUpstream({
      "app/src/screens/home/HomeView.tsx": "export const HomeView = () => 'v1';\n",
      "app/src/screens/profile/ProfileView.tsx": "export const ProfileView = () => 'v1';\n",
      "app/src/screens/camera/CameraView.tsx": "export const CameraView = () => 'v1';\n",
      "app/src/theme/tokens.css": ":root { --accent: blue; }\n",
      "app/server/index.ts": "export {};\n",
    });
    await git(repoDir, "pull", "origin", "main");
    await store.writeManifest(storageRoot, SLUG, {
      ...(await readDesign()),
      living: { watchPaths: ["app"], reflectedCommit: upstream },
    });
    await pushUpstream({ "app/src/screens/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await git(repoDir, "fetch", "origin", "main");
    expect(staleIds(await open())).toEqual(["profile"]);
  });

  test("mixed folders isolate feature edits but keep top-level files and shared subtrees visible after sync", async () => {
    const { repoDir, storageRoot, pushUpstream, readDesign, click, open } = fixture();
    const feed = "App/Explore/HomeFeed/Feed.swift";
    const card = "App/Explore/ProfileCard/Card.swift";
    const shared = "src/shared/Home/Style.swift";
    const theme = "App/Explore/Theme.swift";
    const baseline = await pushUpstream({
      [feed]: "let rows = 3\n",
      [card]: "let radius = 4\n",
      [shared]: "let spacing = 4\n",
      [theme]: "let tint = 4\n",
      "src/shared/Profile/Style.swift": "let spacing = 5\n",
      ...Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`App/Explore/Layout${i}.swift`, "let size = 4\n"])),
    });
    await trackWithOverview(["App/Explore", "src/camera", "src/shared"], baseline);
    const design = await readDesign();
    await store.writeManifest(storageRoot, SLUG, {
      ...design,
      artboards: design.artboards.map((board) => board.id === "home" ? { ...board, id: "explore-home" } : board),
    });
    await put(path.join(storageRoot, SLUG), "home.html", page('<div data-dc-id="explore-layout-theme"></div>'));

    await pushUpstream({ [card]: "let radius = 8\n" });
    await git(repoDir, "fetch", "origin", "main");
    const report = await open();
    expect(staleIds(report)).toEqual(["profile", "overview"]);
    expect(report.artboards.find((b) => b.artboardId === "explore-home")?.watchPaths).toEqual(["App/Explore/HomeFeed"]);
    expect(report.artboards.find((b) => b.artboardId === "profile")?.watchPaths).toEqual(["App/Explore/ProfileCard"]);
    expect((await click()).refreshingArtboardIds).toEqual(["profile", "overview"]);

    const layout = "App/Explore/Layout6.swift";
    await pushUpstream({ [layout]: "let size = 8\n", [shared]: "let spacing = 8\n", [theme]: "let tint = 8\n" });
    await git(repoDir, "fetch", "origin", "main");
    const after = await open();
    expect(staleIds(after)).toEqual(["explore-home", "profile", "camera", "overview"]);
    for (const board of after.artboards) {
      expect([...board.sharedChangedPaths, ...board.uiChangedPaths]).toEqual(expect.arrayContaining([layout, shared, theme]));
    }
  });

  // The four existing folders plus 28 files fill the budget before counting the overview's root.
  test.each([28, 80])("the shared scope budget covers existing and new files alongside %i direct files", async (count) => {
    const { repoDir, pushUpstream, readDesign, click, open } = fixture();
    const baseline = await pushUpstream(
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`src/Layout${i}.swift`, "let size = 4\n"])),
    );
    await trackWithOverview(["src"], baseline);
    await click();
    const saved = await readDesign();
    expect(saved.living?.watchPaths).toEqual(["src"]);
    expect(saved.livingScopes?.artboards.profile?.watchPaths).toEqual(["src/profile"]);
    expect(saved.livingScopes?.sharedWatchPaths?.length ?? 0).toBeLessThanOrEqual(32);
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await git(repoDir, "fetch", "origin", "main");
    expect(staleIds(await open())).toEqual(["profile", "overview"]);
    const last = `src/Layout${count - 1}.swift`;
    await pushUpstream({ [last]: "let size = 8\n", "src/New.swift": "let size = 1\n" });
    await git(repoDir, "fetch", "origin", "main");
    for (const board of (await open()).artboards) {
      expect([...board.sharedChangedPaths, ...board.uiChangedPaths]).toEqual(expect.arrayContaining([last, "src/New.swift"]));
    }
  });

  test("a new shared folder is not lost when the combined scopes exceed the legacy path budget", async () => {
    const { repoDir, pushUpstream, click, open } = fixture();
    const baseline = await pushUpstream({
      ...Object.fromEntries(Array.from({ length: 27 }, (_, i) => [`src/Home-${i}/Tile.swift`, "let size = 4\n"])),
      "src/Layout.swift": "let inset = 4\n",
      "src/Router.swift": "let count = 2\n",
      "src/Palette.swift": "let tint = 3\n",
    });
    await trackWithOverview(["src"], baseline);
    await click();
    await pushUpstream({ "src/Core/Brand.swift": "let color = 8\n" });
    await git(repoDir, "fetch", "origin", "main");
    expect(staleIds(await open())).toEqual(["home", "profile", "camera", "overview"]);
  });

  test("the feature folder limit keeps oversized trees intact", async () => {
    const { repoDir, pushUpstream, open } = fixture();
    const features = ["Home", "Profile", "Camera"];
    for (let i = 4; i < 65; i++) {
      await mkdir(path.join(repoDir, "src", `${features[i % features.length]}-${i}`));
    }
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await git(repoDir, "fetch", "origin", "main");
    const report = await open();
    expect(staleIds(report)).toEqual(["home", "profile", "camera"]);
    for (const board of report.artboards) expect(board.watchPaths).toEqual(["src"]);
  });

  test("explicit artboard paths override folder names in a mixed directory", async () => {
    const { repoDir, storageRoot, pushUpstream, readDesign, click } = fixture();
    for (const name of ["Layout", "Router", "Palette"]) await put(repoDir, `src/${name}.swift`, "let size = 4\n");
    const manifest = await readDesign();
    const livingScopes = {
      version: 1 as const,
      sharedWatchPaths: ["src/shared"],
      artboards: {
        home: { watchPaths: ["src/profile"] },
        profile: { watchPaths: ["src/home"] },
        camera: { watchPaths: ["src/camera"] },
      },
    };
    await store.writeManifest(storageRoot, SLUG, { ...manifest, livingScopes });
    await pushUpstream({ "src/home/HomeView.tsx": "export const HomeView = () => 'v2';\n" });
    expect((await click()).refreshingArtboardIds).toEqual(["profile"]);
    expect((await readDesign()).livingScopes).toEqual(livingScopes);
  });

  test("shared code, and code no artboard can be matched to, counts for all of them", async () => {
    const { repoDir, pushUpstream, open } = fixture();
    await pushUpstream({ "src/shared/Theme.css": ":root { --accent: red; }\n" });
    await git(repoDir, "fetch", "origin", "main");
    expect(staleIds(await open())).toEqual(["home", "profile", "camera"]);
  });

  test("a folder added after the split was saved is still noticed", async () => {
    const { repoDir, pushUpstream, readDesign, click, open } = fixture();
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    await click();
    expect((await readDesign()).livingScopes?.artboards.profile?.watchPaths).toEqual(["src/profile"]);
    await pushUpstream({ "src/navigation/TabBar.tsx": "export const TabBar = () => 'new';\n" });
    await git(repoDir, "fetch", "origin", "main");
    expect(staleIds(await open())).toEqual(["home", "profile", "camera"]);
  });
});

describe("which artboards a change reaches", () => {
  test("a screen that shows another feature's component follows that code too", async () => {
    const { pushUpstream, click, align } = fixture();
    await align({
      "src/home/HomeView.tsx": "import { ProfileView } from '../profile/ProfileView';\nexport const HomeView = () => ProfileView();\n",
    });
    await pushUpstream({ "src/profile/ProfileView.tsx": "export const ProfileView = () => 'v2';\n" });
    expect((await click()).refreshingArtboardIds).toEqual(["home", "profile"]);
  });

  test("swapping an import is a change, reordering imports is not", async () => {
    const { pushUpstream, click, align } = fixture();
    const view = (imports: string) => `${imports}\nexport const HomeView = () => Header() + Footer();\n`;
    await align({ "src/home/HomeView.tsx": view("import Header from './Old';\nimport Footer from './Footer';") });
    await pushUpstream({ "src/home/HomeView.tsx": view("import Footer from './Footer';\nimport Header from './Old';") });
    expect((await click()).refreshingArtboardIds).toEqual([]);
    await pushUpstream({ "src/home/HomeView.tsx": view("import Footer from './Footer';\nimport Header from './New';") });
    expect((await click()).refreshingArtboardIds).toEqual(["home"]);
  });

  test("a screenshot stored inside the page is still a screenshot", async () => {
    const { storageRoot, pushUpstream, click } = fixture();
    const png = pngOf(1170, 2532).toString("base64");
    await put(path.join(storageRoot, SLUG), "camera.html", page(`<img src="data:image/png;base64,${png}">`));
    await pushUpstream({ "src/camera/CameraView.tsx": "export const CameraView = () => 'v2';\n" });
    expect(await click()).toMatchObject({
      refreshingArtboardIds: [],
      recaptureArtboardIds: [],
      recapturingArtboardIds: ["camera"],
    });
  });
});
