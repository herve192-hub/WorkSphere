import { readFileSync } from "node:fs";

// CI scans all reachable history, so a finding must identify its original commit.
// Print only location/rule metadata; never copy Match, Secret, or source excerpts.
try {
  const findings = JSON.parse(readFileSync(process.argv[2], "utf8"));
  if (!Array.isArray(findings) || findings.some((finding) =>
    !finding || typeof finding.File !== "string" || typeof finding.RuleID !== "string" ||
    typeof finding.Commit !== "string" || !Number.isSafeInteger(finding.StartLine)))
    throw new Error();
  console.log(`Gitleaks findings: ${findings.length}`);
  for (const finding of findings) {
    console.log(JSON.stringify({ file: finding.File, line: finding.StartLine,
      rule: finding.RuleID, commit: finding.Commit }));
  }
} catch {
  console.error("Cannot read a valid Gitleaks JSON report.");
  process.exitCode = 1;
}
