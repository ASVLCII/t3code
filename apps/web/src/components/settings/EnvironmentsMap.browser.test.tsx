import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import * as Atom from "effect/reactivity/Atom";
import * as Cause from "effect/Cause";
import { useEnvironments, type EnvironmentPresentation } from "~/state/environments";
import { preparedConnectionsAtom } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { ensureLocalApi } from "~/localApi";
import { toastManager } from "../ui/toast";
import { EnvironmentsMap } from "./EnvironmentsMap";
import "~/index.css";
import { render } from "../../../test/render";
import { FleetDetails } from "./EnvironmentsMapDetails";
import {
  buildFleetGraph,
  type FleetEnvironmentInput,
  fleetEnvironmentNodeId,
  fleetStacks,
} from "@t3tools/client-runtime/environments-map";

vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: vi.fn() as never,
  useRetainedRelayEnvironments: (() => new Map()) as never,
  useRelayEnvironmentDiscovery: (() => ({ listed: true, error: Option.none() })) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  preparedConnectionsAtom: vi.fn() as never,
  useEnvironmentsWithScope: (() => new Set()) as never,
}));
vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  usePeerLinkHosts: () => [],
}));
vi.mock(import("../../state/use-atom-command"), () => ({ useAtomCommand: vi.fn() as never }));

function machine(label: string, secondaryRouteId?: string): EnvironmentPresentation {
  const environmentId = EnvironmentId.make(label);
  const route = (connectionId: string, httpBaseUrl: string) => ({
    target: new BearerConnectionTarget({ environmentId, label, connectionId }),
    profile: Option.some(
      new BearerConnectionProfile({
        environmentId,
        label,
        connectionId,
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      }),
    ),
  });
  return {
    environmentId,
    label,
    displayUrl: null,
    relayManaged: false,
    pinned: false,
    entry:
      label === "Local"
        ? {
            target: new PrimaryConnectionTarget({
              environmentId,
              label,
              httpBaseUrl: "http://localhost:12345",
              wsBaseUrl: "ws://localhost:12345/ws",
            }),
            profile: Option.none(),
            enabled: true,
          }
        : {
            ...route("lan", "http://192.168.1.20:3773/"),
            enabled: true,
            alternateRoutes: [
              route("vpn", "https://desk.tail1234.ts.net/"),
              route("public", "https://desk.example.com/"),
            ],
          },
    connection: {
      phase: "connected",
      error: null,
      traceId: null,
      generation: 7,
      ...(secondaryRouteId ? { secondaryRouteId } : {}),
    },
    refusedRouteIds: [],
    serverConfig: null,
  };
}

function mapView(environments: EnvironmentPresentation[], active = "lan") {
  vi.mocked(useEnvironments).mockReturnValue({
    isReady: true,
    environments,
    presentationById: new Map(),
  });
  const prepared = environments.map(({ entry }) =>
    Option.some({
      target:
        entry.alternateRoutes?.find(
          ({ target }) =>
            target._tag === "BearerConnectionTarget" && target.connectionId === active,
        )?.target ?? entry.target,
    }),
  );
  vi.mocked(preparedConnectionsAtom).mockReturnValue(Atom.make(prepared) as never);
  return (
    <EnvironmentsMap
      renderSavedEnvironment={() => null}
      renderConnectMachine={() => null}
      onAddEnvironment={() => {}}
    />
  );
}

const linkedAt = DateTime.makeUnsafe("2026-11-19T12:00:00.000Z");
const hubLinks: ReadonlyArray<PeerLinkSummary> = Array.from({ length: 10 }, (_, index) => ({
  environmentId: EnvironmentId.make(`vm-${index + 1}`),
  label: `vm-${index + 1}`,
  urls: [],
  access: "approval-required",
  linkedAt,
  expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
}));
const hub: FleetEnvironmentInput = {
  environmentId: EnvironmentId.make("hub"),
  label: "hub",
  machine: "server",
  phase: "connected",
  enabled: true,
  routes: [],
  activeRouteId: null,
  refusedRouteIds: [],
  offersLinks: true,
  canWriteAccess: true,
  hasLinkAddress: true,
  outgoing: { state: "loaded", links: hubLinks },
};

describe("EnvironmentsMap", () => {
  it("adds a machine known only through a link as that machine, at its address", async () => {
    const vm = EnvironmentId.make("vm-1");
    const graph = buildFleetGraph({
      clientLabel: "This browser",
      environments: [
        {
          ...hub,
          outgoing: {
            state: "loaded",
            links: [{ ...hubLinks[0]!, urls: ["https://vm.example.ts.net"] }],
          },
        },
      ],
      connectMachines: [],
      now: linkedAt,
    });
    const onAddEnvironment = vi.fn();
    await using _screen = await render(
      <FleetDetails
        graph={graph}
        stacks={fleetStacks(graph, new Set())}
        environments={[]}
        connectProblem={null}
        selection={{ kind: "node", id: fleetEnvironmentNodeId(vm) }}
        found={null}
        onSelect={() => {}}
        onLinkFrom={() => {}}
        onLinkBack={() => {}}
        onToggleStack={() => {}}
        renderSavedEnvironment={() => null}
        renderConnectMachine={() => null}
        onAddEnvironment={onAddEnvironment}
      />,
    );

    await page.getByRole("button", { name: "Add environment" }).click();

    // The pairing code goes only to an address that still answers as this machine.
    expect(onAddEnvironment).toHaveBeenCalledWith({
      environmentId: vm,
      label: "vm-1",
      host: "https://vm.example.ts.net",
    });
  });
});

it("keeps simultaneous changes, failures and roles separate for identical route ids", async () => {
  const one = Promise.withResolvers<unknown>();
  const two = Promise.withResolvers<unknown>();
  const command = vi.fn().mockReturnValueOnce(one.promise).mockReturnValueOnce(two.promise);
  vi.mocked(useAtomCommand).mockReturnValue(command);
  const toast = vi.spyOn(toastManager, "add");
  await using screen = await render(
    mapView([machine("Desk", "vpn"), machine("Lab"), machine("Local")]),
  );
  const desk = screen.getByRole("button", { name: "Desk, Public, Not in use" });
  const lab = screen.getByRole("button", { name: "Lab, Public, Not in use" });
  await expect.element(desk).toBeVisible();
  expect(
    screen.container.querySelectorAll('button[aria-haspopup="menu"][aria-label^="Local,"]'),
  ).toHaveLength(0);
  expect(screen.getByRole("button", { name: "Lab, LAN, Primary" }).elements()).toHaveLength(0);
  const pills = Array.from(
    screen.container.querySelectorAll('button[data-fleet-item][aria-haspopup="menu"]'),
  );
  for (const pill of pills) {
    const rect = pill.getBoundingClientRect();
    expect(rect.height).toBeGreaterThanOrEqual(24);
    for (const other of pills) {
      if (other === pill) continue;
      const b = other.getBoundingClientRect();
      expect(rect.bottom <= b.top || b.bottom <= rect.top).toBe(true);
    }
  }
  await desk.click();
  expect(page.getByRole("menuitem").elements()).toHaveLength(0);
  await desk.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Set as primary" }).click();
  await expect.element(desk).toHaveAttribute("aria-busy", "true");
  await expect.element(lab).toHaveAttribute("aria-disabled", "false");
  const movingRoutes = () =>
    screen.container
      .getAnimations({ subtree: true })
      .filter(
        (animation) =>
          animation instanceof CSSAnimation && animation.animationName === "route-connecting",
      ).length;
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 1;
  expect(movingRoutes()).toBe(motion);
  (lab.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Shift>}{F10}{/Shift}");
  await page.getByRole("menuitem", { name: "Set as secondary" }).click();
  await expect.element(lab).toHaveAttribute("aria-busy", "true");
  expect(movingRoutes()).toBe(2 * motion);
  expect(command.mock.calls).toEqual([
    [{ environmentId: "Desk", generation: 7, role: "primary", routeId: "public" }],
    [{ environmentId: "Lab", generation: 7, role: "secondary", routeId: "public" }],
  ]);
  one.resolve({ _tag: "Failure", cause: Cause.fail(new Error("Unavailable")) });
  await expect.element(desk).toHaveAttribute("aria-busy", "false");
  expect(movingRoutes()).toBe(motion);
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Desk · Public", description: "Unavailable" }),
  );
  await expect.element(lab).toHaveAttribute("aria-busy", "true");
  two.resolve({ _tag: "Success" });
  await expect.element(lab).toHaveAttribute("aria-busy", "false");
  await screen.rerender(
    mapView([machine("Desk", "vpn"), machine("Lab", "public"), machine("Local")]),
  );
  await expect
    .element(screen.getByRole("button", { name: "Lab, Public, Secondary" }))
    .toBeVisible();
  await expect.element(desk).toBeVisible();
  toast.mockRestore();
});

it("swaps or disables only the live secondary and follows the prepared route", async () => {
  const command = vi.fn(async () => ({ _tag: "Success" }));
  vi.mocked(useAtomCommand).mockReturnValue(command as never);
  await using screen = await render(mapView([machine("Desk", "vpn")]));
  const primary = screen.getByRole("button", { name: "Desk, LAN, Primary" });
  await expect.element(primary).toBeVisible();
  const solidRoutes = () =>
    Array.from(
      document.querySelectorAll<SVGPathElement>('path[vector-effect="non-scaling-stroke"]'),
    ).filter((path) => path.style.clipPath === "inset(0px) stroke-box");
  const [initialRoute] = solidRoutes();
  expect(initialRoute).toBeDefined();
  expect(initialRoute?.hasAttribute("stroke-dasharray")).toBe(false);
  primary
    .element()
    .dispatchEvent(new PointerEvent("click", { pointerType: "touch", detail: 1, bubbles: true }));
  await page.getByRole("menuitem", { name: "Set as secondary" }).click();
  expect(command).toHaveBeenCalledWith({
    environmentId: "Desk",
    generation: 7,
    role: "secondary",
    routeId: "lan",
  });
  await expect.element(primary).toBeVisible();
  await screen.rerender(mapView([machine("Desk", "lan")], "vpn"));
  const secondary = screen.getByRole("button", { name: "Desk, LAN, Secondary" });
  const border = secondary.element().querySelector("rect");
  if (!border) throw new Error("Missing secondary route border");
  const inset = 0.5 + border.rx.baseVal.value * (1 - Math.SQRT1_2);
  for (const x of [inset, border.width.baseVal.value + 1 - inset]) {
    for (const y of [inset, border.height.baseVal.value + 1 - inset]) {
      expect(border.isPointInStroke(new DOMPoint(x, y))).toBe(true);
    }
  }
  expect(solidRoutes()).toHaveLength(1);
  expect(solidRoutes()[0]).not.toBe(initialRoute);
  await secondary.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Set as primary" }).click();
  expect(command).toHaveBeenLastCalledWith({
    environmentId: "Desk",
    generation: 7,
    role: "primary",
    routeId: "lan",
  });
  await secondary.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Disable secondary" }).click();
  expect(command).toHaveBeenLastCalledWith({
    environmentId: "Desk",
    generation: 7,
    role: "secondary",
    routeId: null,
    expectedSecondaryRouteId: "lan",
  });
});

it("dismisses a stale disable menu when the secondary changes within a generation", async () => {
  const command = vi.fn(async () => ({ _tag: "Success" }));
  vi.mocked(useAtomCommand).mockReturnValue(command as never);
  await using screen = await render(mapView([machine("Desk", "public"), machine("Lab", "public")]));
  const disable = page.getByRole("menuitem", { name: "Disable secondary" });
  await screen.getByRole("button", { name: "Desk, Public, Secondary" }).click({ button: "right" });
  await expect.element(disable).toBeVisible();
  await screen.rerender(mapView([machine("Desk", "public"), machine("Lab", "vpn")]));
  await expect.element(disable).toBeVisible();
  await screen.rerender(mapView([machine("Desk", "vpn"), machine("Lab", "vpn")]));
  expect(disable.elements()).toHaveLength(0);
  expect(command).not.toHaveBeenCalled();
  await expect
    .element(screen.getByRole("button", { name: /Desk, Tailscale HTTPS, Secondary/ }))
    .toBeVisible();

  // A menu may already have resolved a click when the dismissal reaches it.
  const delayed = Promise.withResolvers<string>();
  using show = vi.spyOn(ensureLocalApi().contextMenu, "show").mockReturnValueOnce(delayed.promise);
  await screen
    .getByRole("button", { name: /Desk, Tailscale HTTPS, Secondary/ })
    .click({ button: "right" });
  expect(show).toHaveBeenCalledOnce();
  await screen.rerender(mapView([machine("Desk", "public"), machine("Lab", "vpn")]));
  delayed.resolve("disable");
  await delayed.promise;
  expect(command).not.toHaveBeenCalled();
});
