import type { FlowFacade } from "@nones/agentflow";
import { createBoard } from "@nones/agentflow-beads";
import dynamicSteps from "./dynamic-steps";

export default async function parallelOperations(flow: FlowFacade) {
  const directories = [
    Bun.env.AGENTFLOW_FIRST_BOARD,
    Bun.env.AGENTFLOW_SECOND_BOARD,
  ];
  return Promise.all(
    directories.map(async (directory) => {
      const board = directory ? createBoard({ cwd: directory }) : undefined;
      const [run, ready] = await Promise.all([
        dynamicSteps(flow),
        board?.ready(),
      ]);
      return {
        ...run,
        ...(board && ready
          ? { board: board.cwd, ready: ready.map((issue) => issue.id) }
          : {}),
      };
    }),
  );
}
