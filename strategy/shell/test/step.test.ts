import { describe, expect, test } from "bun:test";
import { shellStep, shellStrategy } from "../src/index";

describe("shellStep", () => {
  test("builds a script descriptor with optional handler fields", () => {
    const step = shellStep({
      id: "version",
      waveId: "probe",
      handler: "bun.version",
      handlerVersion: "2",
      description: "Read the Bun version",
      cwd: "/tmp/project",
      dependsOn: [{ waveId: "source", id: "agent" }],
    });

    expect(step).toEqual({
      id: "version",
      kind: "script",
      waveId: "probe",
      handler: "bun.version",
      handlerVersion: "2",
      description: "Read the Bun version",
      cwd: "/tmp/project",
      dependsOn: [{ waveId: "source", id: "agent" }],
    });
    expect(() => JSON.stringify(step)).not.toThrow();
  });

  test("omits absent optional fields", () => {
    expect(
      shellStep({ id: "version", waveId: "probe", handler: "bun.version" }),
    ).toEqual({
      id: "version",
      kind: "script",
      waveId: "probe",
      handler: "bun.version",
    });
  });

  test("accepts an explicit script kind only", () => {
    expect(
      shellStep({
        id: "version",
        waveId: "probe",
        handler: "bun.version",
        kind: "script",
      }).kind,
    ).toBe("script");
    expect(() =>
      shellStep({
        id: "version",
        waveId: "probe",
        handler: "bun.version",
        kind: "gate",
      } as never),
    ).toThrow(/must be "script"/);
  });

  test("rejects raw commands and unknown fields", () => {
    for (const field of ["command", "argv", "env", "shell", "exec"]) {
      expect(() =>
        shellStep({
          id: "version",
          waveId: "probe",
          handler: "bun.version",
          [field]: "echo hi",
        } as never),
      ).toThrow(/not a recognized field/);
    }
  });

  test("rejects invalid IDs, wave IDs and handler names", () => {
    expect(() =>
      shellStep({ id: "", waveId: "probe", handler: "bun.version" }),
    ).toThrow(/id: must not be empty/);
    expect(() =>
      shellStep({ id: "version", waveId: "", handler: "bun.version" }),
    ).toThrow(/waveId: must not be empty/);
    expect(() =>
      shellStep({ id: "version", waveId: "probe", handler: "/bin/echo" }),
    ).toThrow(/registered handler name/);
    expect(() =>
      shellStep({ id: "version", waveId: "probe", handler: "echo hi" }),
    ).toThrow(/registered handler name/);
  });

  test("rejects malformed dependencies", () => {
    expect(() =>
      shellStep({
        id: "version",
        waveId: "probe",
        handler: "bun.version",
        dependsOn: {} as never,
      }),
    ).toThrow(/must be an array/);
    expect(() =>
      shellStep({
        id: "version",
        waveId: "probe",
        handler: "bun.version",
        dependsOn: [{ waveId: "source", id: "agent", command: "x" }] as never,
      }),
    ).toThrow(/not a recognized field/);
    expect(() =>
      shellStep({
        id: "version",
        waveId: "probe",
        handler: "bun.version",
        dependsOn: [{ waveId: "", id: "agent" }],
      }),
    ).toThrow(/waveId: must not be empty/);
  });
});

describe("shellStrategy", () => {
  test("compiles one named handler into a sealed empty-wave plan", () => {
    expect(shellStrategy.id).toBe("shell");
    expect(shellStrategy.singleAdapter).toBe(true);
    expect(shellStrategy.presentationConfiguration).toEqual({
      layout: "workflow",
    });

    expect(shellStrategy.compile({ handler: "bun.version" })).toEqual({
      waves: [{ id: "wave-1", agents: [] }],
      scripts: [
        {
          id: "shell",
          kind: "script",
          waveId: "wave-1",
          handler: "bun.version",
        },
      ],
      sealed: true,
    });
  });

  test("supports a custom step ID and optional handler fields", () => {
    expect(
      shellStrategy.compile({
        handler: "bun.version",
        id: "version",
        handlerVersion: "2",
        description: "Read the version",
      }),
    ).toEqual({
      waves: [{ id: "wave-1", agents: [] }],
      scripts: [
        {
          id: "version",
          kind: "script",
          waveId: "wave-1",
          handler: "bun.version",
          handlerVersion: "2",
          description: "Read the version",
        },
      ],
      sealed: true,
    });
  });

  test("rejects raw commands and unknown fields", () => {
    expect(() => shellStrategy.compile(null)).toThrow(
      /shell strategy input: must be a plain object/,
    );
    expect(() => shellStrategy.compile({})).toThrow(/handler/);
    expect(() =>
      shellStrategy.compile({
        handler: "bun.version",
        command: "bun --version",
      }),
    ).toThrow(/not a recognized field/);
    expect(() =>
      shellStrategy.compile({ handler: "bun.version", argv: ["bun"] }),
    ).toThrow(/not a recognized field/);
    expect(() => shellStrategy.compile({ handler: "bun version" })).toThrow(
      /registered handler name/,
    );
  });
});
