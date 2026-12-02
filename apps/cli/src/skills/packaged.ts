import { join } from "node:path";
import { CliError } from "../errors";
import {
  describeSkillTree,
  locateCanonicalSkillSource,
  skillTreeDigest,
} from "./package-source";

export interface PackagedSkillTree {
  root: string;
  origin: "packaged" | "canonical";
  digest: string;
}

export async function loadPackagedSkillTree(
  options: { moduleDirectory?: string } = {},
): Promise<PackagedSkillTree> {
  const moduleDirectory = options.moduleDirectory ?? import.meta.dir;
  const packagedRoot = join(moduleDirectory, "skills");
  const canonical = locateCanonicalSkillSource(moduleDirectory);
  const root = canonical?.root ?? packagedRoot;
  const report = await describeSkillTree(root);
  if (report.missing.length > 0 || report.unlisted.length > 0) {
    throw new CliError("the skill tree is incomplete", {
      hint: [...report.missing, ...report.unlisted].join(", "),
    });
  }
  if (canonical !== null) {
    return { root, origin: "canonical", digest: await skillTreeDigest(root) };
  }

  const digest = report.descriptor.source?.digest;
  if (digest === undefined) {
    throw new CliError("the packaged skill descriptor has no source digest", {
      hint: "reinstall agentflow from a release build",
    });
  }
  return { root, origin: "packaged", digest };
}
