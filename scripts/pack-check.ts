import { cliPackage, pack, packageNames } from "./packages";
import { installSmoke, scratch } from "./packed-consumer";

await scratch("agentflow-packs", async (directory) => {
  const artifacts = await pack(packageNames, directory);
  await installSmoke(artifacts, ["@nones/agentflow-core"]);
  await installSmoke(artifacts, [cliPackage]);
  await installSmoke(artifacts, [
    cliPackage,
    "@nones/agentflow-opencode",
    "@nones/agentflow-strategy-workflow",
  ]);
  await installSmoke(artifacts, packageNames);
});
