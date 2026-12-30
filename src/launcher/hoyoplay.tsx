import { Aria2 } from "@aria2";
import { CommonUpdateProgram } from "@common-update-ui";
import { createConfiguration } from "@config";
import { Locale } from "@locale";
import {
  alert,
  fatal,
  getKey,
  humanFileSize,
  open,
  openDir,
  setKey,
} from "@utils";
import {
  activateStorageNamespace,
  withStorageNamespace,
} from "../utils/hoyoplay-storage";
import { Wine } from "@wine";
import {
  Button,
  Modal,
  ModalBody,
  ModalCloseButton,
  ModalContent,
  ModalFooter,
  ModalHeader,
  ModalOverlay,
  Progress,
  ProgressIndicator,
} from "@hope-ui/solid";
import {
  Accessor,
  For,
  JSXElement,
  Show,
  createEffect,
  createSignal,
} from "solid-js";
import { createGameInstallationDirectorySanitizer } from "../accidental-complexity";
import { ChannelClient } from "../channel-client";
import { Config } from "../config/config-def";
import type { Github } from "../github";
import { createClient as createGenshinOsClient } from "../clients/hk4eos";
import { createClient as createHsrOsClient } from "../clients/hkrpgos";
import { createClient as createZzzOsClient } from "../clients/napos";
import { createClient as createPpOsClient } from "../clients/hygos";
import genshinFallbackIcon from "../assets/Nahida.cr.png";
import hsrFallbackIcon from "../icons/March7th.cr.png";
import zzzFallbackIcon from "../icons/ZZZ_Bang.cr.png";
import ppFallbackIcon from "../icons/Paimon.cr.png";
import {
  createHoyoplayTaskQueueState,
  humanDuration,
} from "./hoyoplay-task-queue";
import { getGameIcons, getUpdateSizeBytes } from "./hoyoplay-hyp";
import { InstallOptions } from "./install-options";
import type { SophonGame } from "../sophon/game";
import type { SophonActivity } from "../sophon/activity";
import { DownloadDetails } from "./download-details";
import "./hoyoplay.css";
import {
  applyHsrFpsRegistry,
  createDelayedCompanion,
  ensureGenshinFpsUnlocker,
  getFpsConfig,
  setFpsConfig,
  startGenshinFpsUnlockScript,
  withD3DMetalPerformanceEnv,
  withDxmtPreferredMaxFrameRate,
  withWineExec2Transform,
} from "./hoyoplay-injections";
import {
  createHoyoplayWineProxy,
  ensureHoyoplayGameWine,
  ensureHoyoplayD3DMetalRuntime,
  getHoyoplayD3DMetalPath,
  getHoyoplayGameWineTag,
  getHoyoplayGameRenderer,
  getHoyoplayWineBin,
  getHoyoplayWineOptions,
  HOYOPLAY_RENDERER_D3DMETAL,
  HOYOPLAY_RENDERER_DXMT,
  setHoyoplayGameRenderer,
  setHoyoplayGameWineTag,
  SHARED_WINE_TAG,
  type HoyoplayWineRef,
  type HoyoplayRenderer,
} from "./hoyoplay-wine";

type HoyoplayGameId = "genshin" | "hsr" | "zzz" | "pp";

export type HoyoplayGameSpec = {
  id: HoyoplayGameId;
  // HoYoPlay game biz, same as the client's server id (e.g. "hk4e_global")
  biz: string;
  namespace: string;
  title: string;
  fallbackIcon: string;
  fpsSupported: boolean;
  createClient: (options: {
    wine: Wine;
    aria2: Aria2;
    locale: Locale;
  }) => Promise<ChannelClient>;
};

type GameState = {
  id: HoyoplayGameId;
  biz: string;
  namespace: string;
  title: string;
  client: ChannelClient;
  config: Config;
  ConfigurationUI: (props: {
    onClose: (action: "check-integrity" | "close") => void;
  }) => JSXElement;
  fallbackIcon: string;
  fpsSupported: boolean;
  fpsEnabled: Accessor<boolean>;
  setFpsEnabled: (value: boolean) => void;
  fpsTarget: Accessor<string>;
  setFpsTarget: (value: string) => void;
  wineRef: HoyoplayWineRef;
  updateSizeBytes: Accessor<number>;
  setUpdateSizeBytes: (value: number) => void;
  wineTag: Accessor<string>;
  setWineTag: (value: string) => void;
  renderer: Accessor<HoyoplayRenderer>;
  setRenderer: (value: HoyoplayRenderer) => void;
  wineOptions: {
    tag: string;
    displayName: string;
    url: string;
  }[];
};

export const DEFAULT_HOYOPLAY_GAME_SPECS: HoyoplayGameSpec[] = [
  {
    id: "genshin",
    biz: "hk4e_global",
    namespace: "hpgenshin",
    title: "Genshin Impact",
    fallbackIcon: genshinFallbackIcon,
    fpsSupported: true,
    createClient: createGenshinOsClient,
  },
  {
    id: "hsr",
    biz: "hkrpg_global",
    namespace: "hphsr",
    title: "Honkai: Star Rail",
    fallbackIcon: hsrFallbackIcon,
    fpsSupported: true,
    createClient: createHsrOsClient,
  },
  {
    id: "zzz",
    biz: "nap_global",
    namespace: "hpzzz",
    title: "Zenless Zone Zero",
    fallbackIcon: zzzFallbackIcon,
    fpsSupported: false,
    createClient: createZzzOsClient,
  },
  {
    id: "pp",
    biz: "hyg_global",
    namespace: "hppp",
    title: "Petit Planet",
    fallbackIcon: ppFallbackIcon,
    fpsSupported: false,
    createClient: createPpOsClient,
  },
];

function sanitizeFps(value: string) {
  const fps = Math.trunc(Number(value));
  return Number.isFinite(fps) && fps > 0 ? fps : 120;
}

function namespacedProgram(
  aria2: Aria2,
  baseWine: Wine,
  game: GameState,
  d3dmetalPath: Accessor<string>,
  program: () => CommonUpdateProgram
): () => CommonUpdateProgram {
  return async function* () {
    game.wineRef.current = yield* ensureHoyoplayGameWine({
      aria2,
      baseWine,
      gameId: game.id,
      wineTag: game.wineTag(),
      renderer: game.renderer(),
      d3dmetalPath: d3dmetalPath(),
    });
    const iterator = await withStorageNamespace(game.namespace, async () =>
      program()
    );
    while (true) {
      const result = await withStorageNamespace(game.namespace, async () =>
        iterator.next()
      );
      if (result.done) return;
      yield result.value;
    }
  };
}

export async function createHoyoplayLauncher({
  wine,
  locale,
  aria2,
  github,
  onCheckUpdate,
  appSupportName = "Yaagl OS",
  specs = DEFAULT_HOYOPLAY_GAME_SPECS,
}: {
  wine: Wine;
  locale: Locale;
  aria2: Aria2;
  github: Github;
  onCheckUpdate: () => void;
  appSupportName?: string;
  specs?: HoyoplayGameSpec[];
}) {
  const baseWine = wine;
  const initialD3DMetalPath = await getHoyoplayD3DMetalPath();
  const [d3dmetalPath, setD3DMetalPath] = createSignal(initialD3DMetalPath);

  const games: GameState[] = [];
  const gameIcons = await getGameIcons(specs[0]?.biz.endsWith("_cn") ?? false);

  for (const spec of specs) {
    const wineRef: HoyoplayWineRef = { current: baseWine };
    const gameWine = createHoyoplayWineProxy(wineRef);
    const client = await withStorageNamespace(spec.namespace, async () =>
      spec.createClient({ wine: gameWine, aria2, locale })
    );
    const { UI: ConfigurationUI, config } = await withStorageNamespace(
      spec.namespace,
      async () => {
        // Upstream's PP apps turn the Steam fix on at first setup, which this
        // launcher never runs; default it on unless the user has chosen.
        if (spec.id === "pp")
          await getKey("config_steam_patch").catch(() =>
            setKey("config_steam_patch", "true")
          );
        return createConfiguration({
          aria2,
          wine: gameWine,
          locale,
          gameInstallDir: client.installDir,
          configForChannelClient: client.createConfig,
          sophon: client.sophon,
          onCheckUpdate,
        });
      }
    );
    // Upstream artwork's icon is the current event banner; the sidebar wants
    // the game's own icon.
    client.uiContent.iconImage = gameIcons[spec.biz] ?? spec.fallbackIcon;
    const [updateSizeBytes, setUpdateSizeBytes] = createSignal(0);
    const fps = await getFpsConfig(spec.id);
    const [fpsEnabled, setFpsEnabled] = createSignal(fps.enabled);
    const [fpsTarget, setFpsTarget] = createSignal(String(fps.target));
    const initialWineTag = await getHoyoplayGameWineTag(spec.id);
    const [wineTag, setWineTag] = createSignal(initialWineTag);
    const initialRenderer = await getHoyoplayGameRenderer(spec.id);
    const [renderer, setRenderer] =
      createSignal<HoyoplayRenderer>(initialRenderer);
    const wineOptions = await getHoyoplayWineOptions(initialWineTag);

    games.push({
      ...spec,
      client,
      config: config as Config,
      ConfigurationUI,
      fpsEnabled,
      setFpsEnabled,
      fpsTarget,
      setFpsTarget,
      wineRef,
      updateSizeBytes,
      setUpdateSizeBytes,
      wineTag,
      setWineTag,
      renderer,
      setRenderer,
      wineOptions,
    });
  }

  const { selectPath } = await createGameInstallationDirectorySanitizer({
    openFolderDialog: async () =>
      await openDir(locale.get("SELECT_INSTALLATION_DIR")),
    locale,
  });

  function launchProgram(game: GameState): CommonUpdateProgram {
    return (async function* () {
      const fpsEnabled = game.fpsSupported && game.fpsEnabled();
      const fpsTarget = sanitizeFps(game.fpsTarget());
      const activeWine = game.wineRef.current;
      const renderer = game.renderer();

      if (
        renderer === HOYOPLAY_RENDERER_D3DMETAL &&
        game.wineTag() === SHARED_WINE_TAG
      ) {
        throw new Error(
          "D3DMetal requires a per-game Wine selection. Choose a Wine version instead of Shared launcher Wine so the shared YAAGL runtime stays untouched."
        );
      }
      if (renderer === HOYOPLAY_RENDERER_D3DMETAL) {
        const runtimePath = yield* ensureHoyoplayD3DMetalRuntime({
          aria2,
          github,
        });
        setD3DMetalPath(runtimePath);
      }

      if (game.id === "genshin" && fpsEnabled) {
        yield* ensureGenshinFpsUnlocker(aria2, activeWine);
      }
      if (game.id === "hsr" && fpsEnabled) {
        yield ["setStateText", "PATCHING"];
        await applyHsrFpsRegistry(activeWine, fpsTarget);
      }

      const shouldTransformEnv =
        renderer === HOYOPLAY_RENDERER_D3DMETAL ||
        (fpsEnabled && (game.id === "genshin" || game.id === "hsr"));
      let fpsUnlockerEnv: Record<string, string> = {};
      const fpsUnlockerCompanion =
        game.id === "genshin" && fpsEnabled
          ? createDelayedCompanion(async () => {
              const launchEnv = fpsUnlockerEnv;
              const unlockerWineBin = await getHoyoplayWineBin(
                game.id,
                game.wineTag()
              );
              return startGenshinFpsUnlockScript(
                activeWine,
                fpsTarget,
                unlockerWineBin,
                launchEnv
              );
            })
          : undefined;
      const launchWithEnv = () =>
        shouldTransformEnv
          ? withWineExec2Transform(
              activeWine,
              env => {
                const d3dmetalEnv =
                  renderer === HOYOPLAY_RENDERER_D3DMETAL
                    ? withD3DMetalPerformanceEnv(env)
                    : env;
                return fpsEnabled && renderer === HOYOPLAY_RENDERER_DXMT
                  ? withDxmtPreferredMaxFrameRate(d3dmetalEnv, fpsTarget)
                  : d3dmetalEnv;
              },
              () => game.client.launch(game.config),
              fpsUnlockerCompanion && {
                start(env) {
                  fpsUnlockerEnv = env;
                  fpsUnlockerCompanion.schedule();
                },
                stop() {
                  return fpsUnlockerCompanion.stop();
                },
              }
            )
          : game.client.launch(game.config);

      try {
        yield* launchWithEnv();
      } finally {
        await fpsUnlockerCompanion?.stop();
      }
    })();
  }

  return function HoyoplayLauncher() {
    const [selectedGameIndex, setSelectedGameIndex] = createSignal(0);
    const selectedGame = () => games[selectedGameIndex()];
    const [settingsOpen, setSettingsOpen] = createSignal(false);
    const [nativeSettingsGame, setNativeSettingsGame] =
      createSignal<GameState>();
    const [videoLoaded, setVideoLoaded] = createSignal(false);
    let restoreNativeSettingsNamespace: (() => void) | undefined;
    const [
      statusText,
      progress,
      programBusy,
      taskQueue,
      downloadEta,
      estimatedSpeedBps,
      setPendingSizeBytes,
    ] = createHoyoplayTaskQueueState({ locale });

    // The game whose program is running; it may not be the selected one.
    const [activeGame, setActiveGame] = createSignal<GameState>();
    const activeSophon = () => activeGame()?.client.sophon;
    const [detailsOpen, setDetailsOpen] = createSignal(false);

    function queue(game: GameState, program: () => CommonUpdateProgram) {
      const run = namespacedProgram(
        aria2,
        baseWine,
        game,
        d3dmetalPath,
        program
      );
      taskQueue.next(async function* () {
        setActiveGame(game);
        try {
          yield* run();
        } finally {
          setActiveGame(undefined);
          setDetailsOpen(false);
        }
      });
    }

    function pause() {
      activeSophon()
        ?.cancel()
        .catch(error => alert("Error", String(error)));
    }

    // Sophon only knows a game's state after refresh(); until then every
    // client reports updateRequired(). Refresh one game at a time (they share
    // one SophonCLI process).
    let refreshed = Promise.resolve();
    games.forEach(game => {
      const sophon = game.client.sophon;
      const ready = (refreshed = refreshed.then(() => sophon?.refresh()));
      queue(game, () =>
        (async function* () {
          await ready;
          // Skip the startup patch-revert/integrity-check pass for a game
          // that needs an update: repairing a stale install against the
          // latest manifest re-downloads it instead of prompting to update.
          if (game.client.updateRequired()) return;
          yield* game.client.init(game.config);
        })()
      );
      if (sophon) {
        let latest = 0;
        createEffect(() => {
          sophon.action(); // re-estimate whenever Sophon's next action changes
          const request = ++latest;
          void getUpdateSizeBytes(game.biz, sophon).then(bytes => {
            if (request === latest) game.setUpdateSizeBytes(bytes);
          });
        });
      }
    });

    const [installDialogGame, setInstallDialogGame] = createSignal<GameState>();
    let restoreInstallDialogNamespace: (() => void) | undefined;

    // The dialog may change the install directory (setKey), so the game's
    // storage namespace stays active while it is open.
    function openInstallDialog(game: GameState) {
      restoreInstallDialogNamespace?.();
      restoreInstallDialogNamespace = activateStorageNamespace(game.namespace);
      setInstallDialogGame(game);
    }

    function closeInstallDialog() {
      restoreInstallDialogNamespace?.();
      restoreInstallDialogNamespace = undefined;
      setInstallDialogGame(undefined);
    }

    async function saveWineSettings(game: GameState) {
      await setHoyoplayGameWineTag(game.id, game.wineTag());
    }

    async function saveRendererSettings(game: GameState) {
      await setHoyoplayGameRenderer(game.id, game.renderer());
    }

    async function saveFpsSettings(game: GameState) {
      const fps = sanitizeFps(game.fpsTarget());
      game.setFpsTarget(String(fps));
      await setFpsConfig(game.id, game.fpsEnabled(), String(fps));
    }

    async function onPrimaryAction() {
      if (programBusy()) return;
      const game = selectedGame();
      const sophon = game.client.sophon;
      if (sophon?.loading()) return;
      await saveWineSettings(game);
      await saveRendererSettings(game);
      await saveFpsSettings(game);

      if (sophon?.error()) {
        await sophon.refresh();
        if (sophon.error()) {
          await alert("Error", sophon.error());
          return;
        }
      }

      if (game.client.installState() === "INSTALLED") {
        if (game.client.updateRequired()) {
          setPendingSizeBytes(game.updateSizeBytes());
          queue(game, () =>
            (async function* () {
              yield* game.client.update();
              // A "patched" flag left by a crashed session would make the
              // next launch skip re-applying patches (DXMT) to the updated
              // files, since init() is skipped while an update is pending.
              await setKey("patched", null);
            })()
          );
        } else {
          queue(game, () => launchProgram(game));
        }
      } else if (sophon?.action()?.action === "resumeInstall") {
        queue(game, () => sophon.performAction());
      } else if (sophon) {
        openInstallDialog(game);
      } else {
        const selection = await selectPath();
        if (!selection) return;
        queue(game, () => game.client.install(selection));
      }
    }

    function actionLabel(game: GameState) {
      const sophon = game.client.sophon;
      if (sophon?.loading()) return locale.get("CHECKING_GAME");
      if (sophon?.error()) return locale.get("D3DMETAL_LICENSE_RETRY");
      if (sophon?.action()?.action === "resumeInstall")
        return locale.get("RESUME");
      if (game.client.installState() !== "INSTALLED") return "Get Game";
      if (!game.client.updateRequired()) return "Start Game";
      if (sophon?.action()?.action === "resumeUpdate")
        return locale.get("RESUME");
      const sizeBytes = game.updateSizeBytes();
      if (sizeBytes <= 0) return locale.get("UPDATE");
      const speedBps = estimatedSpeedBps();
      const etaSuffix =
        speedBps > 0 ? `, ~${humanDuration(sizeBytes / speedBps)}` : "";
      return `${locale.get("UPDATE")} (${humanFileSize(
        sizeBytes
      )}${etaSuffix})`;
    }

    function selectedInstallLabel() {
      const game = selectedGame();
      if (game.client.sophon?.loading()) return "Checking…";
      if (game.client.sophon?.error()) return "Could not check game";
      if (game.client.sophon?.action()?.action === "resumeInstall")
        return "Install paused";
      if (game.client.installState() !== "INSTALLED") return "Not installed";
      return game.client.updateRequired() ? "Update available" : "Ready";
    }

    function selectGame(index: number) {
      setSelectedGameIndex(index);
      setVideoLoaded(false);
    }

    function onPredownload() {
      const game = selectedGame();
      queue(game, () => game.client.predownload());
    }

    function openNativeSettings(game: GameState) {
      restoreNativeSettingsNamespace?.();
      restoreNativeSettingsNamespace = activateStorageNamespace(game.namespace);
      setNativeSettingsGame(game);
    }

    function closeNativeSettings() {
      restoreNativeSettingsNamespace?.();
      restoreNativeSettingsNamespace = undefined;
      setNativeSettingsGame(undefined);
    }

    return (
      <div
        class="hoyoplay-shell"
        style={{
          "background-image": selectedGame().client.uiContent.background
            ? `url(${selectedGame().client.uiContent.background})`
            : undefined,
        }}
      >
        <Show when={selectedGame().client.uiContent.background_video}>
          <video
            class="hoyoplay-video"
            src={selectedGame().client.uiContent.background_video}
            autoplay
            loop
            muted
            playsinline
            onLoadedData={() => setVideoLoaded(true)}
            style={{ opacity: videoLoaded() ? 1 : 0 }}
          />
        </Show>
        <Show when={selectedGame().client.uiContent.background_theme}>
          <div
            class="hoyoplay-theme"
            style={{
              "background-image": `url(${
                selectedGame().client.uiContent.background_theme
              })`,
            }}
          />
        </Show>

        <aside class="hoyoplay-game-rail">
          <button class="hoyoplay-orbit-button" aria-label="HoYoPlay">
            <span />
          </button>
          <div class="hoyoplay-game-icons">
            <For each={games}>
              {(game, index) => (
                <button
                  classList={{
                    "hoyoplay-game-icon": true,
                    active: selectedGameIndex() === index(),
                  }}
                  aria-label={game.title}
                  onClick={() => selectGame(index())}
                >
                  <img
                    src={game.client.uiContent.iconImage ?? game.fallbackIcon}
                    alt=""
                  />
                  <span
                    classList={{
                      "hoyoplay-installed-dot": true,
                      installed: game.client.installState() === "INSTALLED",
                    }}
                  />
                </button>
              )}
            </For>
          </div>
        </aside>

        <main class="hoyoplay-stage" aria-label={selectedGame().title}>
          <div class="hoyoplay-top-actions">
            <button
              class="hoyoplay-icon-button"
              aria-label="Open official page"
              onClick={() => open(selectedGame().client.uiContent.url)}
            >
              <span class="hoyoplay-link-icon" />
            </button>
            <button
              class="hoyoplay-icon-button"
              aria-label="Settings"
              onClick={() => setSettingsOpen(true)}
            >
              <span class="hoyoplay-settings-icon" />
            </button>
          </div>
        </main>

        <section class="hoyoplay-action-area">
          <Show when={programBusy()}>
            <div class="hoyoplay-progress">
              <strong>
                {statusText()}
                {downloadEta() ? ` — ETA ${downloadEta()}` : ""}
              </strong>
              <Progress
                value={progress()}
                indeterminate={progress() === 0}
                size="sm"
                borderRadius={8}
              >
                <ProgressIndicator
                  style={"transition: none;"}
                  borderRadius={8}
                />
              </Progress>
              <div class="hoyoplay-progress-controls">
                <Show when={statusText() === locale.get("GAME_RUNNING")}>
                  <Button
                    size="xs"
                    colorScheme="danger"
                    onClick={() =>
                      activeGame()
                        ?.wineRef.current.killServer()
                        .catch(() => undefined)
                    }
                  >
                    {locale.get("FORCE_CLOSE")}
                  </Button>
                </Show>
                <Show when={activeSophon()?.activity()}>
                  <Button
                    size="xs"
                    variant="subtle"
                    onClick={() => setDetailsOpen(true)}
                  >
                    Stats for nerds
                  </Button>
                </Show>
                <Show when={activeSophon()?.operationRunning()}>
                  <Button
                    size="xs"
                    variant="subtle"
                    disabled={activeSophon()?.cancelling()}
                    onClick={pause}
                  >
                    {locale.get(
                      activeSophon()?.cancelling() ? "PAUSING" : "PAUSE"
                    )}
                  </Button>
                </Show>
              </div>
            </div>
          </Show>
          <Show
            when={
              selectedGame().client.showPredownloadPrompt() && !programBusy()
            }
          >
            <button class="hoyoplay-secondary-button" onClick={onPredownload}>
              Pre-download {selectedGame().client.predownloadVersion()}
            </button>
          </Show>
          <button
            class="hoyoplay-primary-button"
            disabled={programBusy()}
            onClick={() => onPrimaryAction().catch(fatal)}
          >
            <span
              classList={{
                "hoyoplay-action-icon": true,
                download: selectedGame().client.installState() !== "INSTALLED",
              }}
            />
            <span class="hoyoplay-action-copy">
              <span>{actionLabel(selectedGame())}</span>
              <small>{selectedInstallLabel()}</small>
            </span>
          </button>
          <button
            class="hoyoplay-menu-button"
            aria-label="Settings"
            onClick={() => setSettingsOpen(true)}
          >
            <span class="hoyoplay-menu-icon" />
          </button>
        </section>

        <Modal opened={settingsOpen()} onClose={() => setSettingsOpen(false)}>
          <ModalOverlay />
          <ModalContent width={620} maxWidth={620}>
            <ModalCloseButton />
            <ModalHeader>{selectedGame().title}</ModalHeader>
            <ModalBody>
              <label class="hoyoplay-setting-row">
                <span>Wine</span>
                <select
                  value={selectedGame().wineTag()}
                  onInput={event =>
                    selectedGame().setWineTag(event.currentTarget.value)
                  }
                >
                  <For each={selectedGame().wineOptions}>
                    {item => (
                      <option value={item.tag}>{item.displayName}</option>
                    )}
                  </For>
                </select>
              </label>
              <p class="hoyoplay-settings-muted">
                Shared uses the launcher Wine. Per-game selections are cached
                under{" "}
                <code>Application Support/{appSupportName}/hoyoplay-wines</code>{" "}
                and still use the shared <code>wineprefix</code>.
              </p>
              <label class="hoyoplay-setting-row">
                <span>Renderer</span>
                <select
                  value={selectedGame().renderer()}
                  onInput={event =>
                    selectedGame().setRenderer(
                      event.currentTarget.value as HoyoplayRenderer
                    )
                  }
                >
                  <option value={HOYOPLAY_RENDERER_DXMT}>DXMT</option>
                  <option value={HOYOPLAY_RENDERER_D3DMETAL}>
                    D3DMetal (experimental)
                  </option>
                </select>
              </label>
              <Show
                when={selectedGame().renderer() === HOYOPLAY_RENDERER_D3DMETAL}
              >
                <p class="hoyoplay-settings-muted">
                  D3DMetal is downloaded automatically on first launch and
                  applied only to per-game Wine, so the shared YAAGL Wine stays
                  compatible with older launchers. Cached under{" "}
                  <code>
                    Application Support/{appSupportName}/hoyoplay-renderers
                  </code>
                  .
                </p>
              </Show>
              <Show
                when={selectedGame().fpsSupported}
                fallback={
                  <p class="hoyoplay-settings-muted">
                    FPS unlock is not wired for this game yet.
                  </p>
                }
              >
                <label class="hoyoplay-setting-row">
                  <span>FPS unlock</span>
                  <input
                    type="checkbox"
                    checked={selectedGame().fpsEnabled()}
                    onInput={event =>
                      selectedGame().setFpsEnabled(event.currentTarget.checked)
                    }
                  />
                </label>
                <label class="hoyoplay-setting-row">
                  <span>Target FPS</span>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={selectedGame().fpsTarget()}
                    onInput={event =>
                      selectedGame().setFpsTarget(event.currentTarget.value)
                    }
                  />
                </label>
                <p class="hoyoplay-settings-muted">
                  Off keeps DXMT at upstream 60 FPS. On sets DXMT when the DXMT
                  renderer is active, and always applies the game unlock method.
                </p>
              </Show>
            </ModalBody>
            <ModalFooter gap="$3">
              <Button
                variant="ghost"
                onClick={() => {
                  setSettingsOpen(false);
                  openNativeSettings(selectedGame());
                }}
              >
                Advanced YAAGL Settings
              </Button>
              <Button
                onClick={() =>
                  Promise.all([
                    saveWineSettings(selectedGame()),
                    saveRendererSettings(selectedGame()),
                    saveFpsSettings(selectedGame()),
                  ]).then(() => setSettingsOpen(false))
                }
              >
                Save
              </Button>
            </ModalFooter>
          </ModalContent>
        </Modal>

        <Modal
          opened={!!nativeSettingsGame()}
          onClose={closeNativeSettings}
          scrollBehavior="inside"
        >
          <ModalOverlay />
          <Show when={nativeSettingsGame()}>
            {game => {
              const UI = game().ConfigurationUI;
              return (
                <UI
                  onClose={action => {
                    const savedGame = game();
                    closeNativeSettings();
                    if (action === "check-integrity") {
                      queue(savedGame, () => savedGame.client.checkIntegrity());
                    }
                  }}
                />
              );
            }}
          </Show>
        </Modal>
        <Show when={installDialogGame()}>
          {game => (
            <Modal
              opened
              onClose={closeInstallDialog}
              centered
              scrollBehavior="inside"
            >
              <ModalOverlay />
              <InstallOptions
                game={game().client.sophon as SophonGame}
                verification={false}
                selectPath={selectPath}
                onClose={closeInstallDialog}
                onConfirm={selection => {
                  const savedGame = game();
                  const sophon = savedGame.client.sophon as SophonGame;
                  const directory = sophon.installDir();
                  closeInstallDialog();
                  queue(savedGame, () => sophon.install(directory, selection));
                }}
              />
            </Modal>
          )}
        </Show>
        <Show when={detailsOpen() && activeSophon()?.activity()}>
          <Modal
            opened
            onClose={() => setDetailsOpen(false)}
            size="full"
            scrollBehavior="inside"
            motionPreset="none"
          >
            <ModalOverlay />
            <DownloadDetails
              locale={locale}
              activity={activeSophon()?.activity() as SophonActivity}
              history={activeSophon()?.history() ?? []}
              cancelling={activeSophon()?.cancelling() ?? false}
              onClose={() => setDetailsOpen(false)}
              onCancel={pause}
            />
          </Modal>
        </Show>
      </div>
    );
  };
}
