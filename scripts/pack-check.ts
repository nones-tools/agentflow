import { pack, packageNames } from "./packages";
import { installSmoke, scratch } from "./packed-consumer";

await scratch("agentflow-packs", async (directory) => {
  const artifacts = await pack(packageNames, directory);
  await installSmoke(artifacts, packageNames);
});
