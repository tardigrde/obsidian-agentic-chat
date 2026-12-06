import { describe, expect, it } from "vitest";
import { planInstall } from "../scripts/lib/install-plan.mjs";

describe("install:local plan", () => {
  it("builds the bundle before it copies, so a stale main.js is never installed", () => {
    expect(planInstall(["/vault"])).toEqual({ watch: false, build: true, vaultArg: "/vault" });
  });

  it("--no-build copies the existing bundle", () => {
    expect(planInstall(["--no-build", "/vault"]).build).toBe(false);
  });

  it("--watch builds on its own, so the plain build step is off", () => {
    expect(planInstall(["--watch", "/vault"])).toEqual({ watch: true, build: false, vaultArg: "/vault" });
  });

  it("finds the vault path whatever the flag order", () => {
    expect(planInstall(["/vault", "--no-build"]).vaultArg).toBe("/vault");
    expect(planInstall([]).vaultArg).toBeUndefined();
  });
});
