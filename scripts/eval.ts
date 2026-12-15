// `npm run eval`: accuracy per family and per action, then every failing case. Exit code 1 on any failure.
// What it measures and how to add a case: docs/evals.md.
import { runEvals } from "./eval-core";

function percent(passed: number, total: number): string {
  return total === 0 ? "n/a" : `${((passed / total) * 100).toFixed(1)}%`;
}

const report = runEvals();
for (const family of report.families) {
  console.log(`${family.family}: ${family.passed}/${family.total} (${percent(family.passed, family.total)})`);
  for (const [group, [passed, total]] of [...family.groups].sort()) {
    console.log(
      `  ${group.padEnd(12)} ${String(passed).padStart(3)}/${String(total).padEnd(3)} ${percent(passed, total)}`
    );
  }
}
if (report.failures.length > 0) {
  console.log(`\n${report.failures.length} failing:`);
  for (const failure of report.failures) {
    console.log(`- ${failure.family}:${failure.line} ${JSON.stringify(failure.words)}`);
    console.log(`    expected ${failure.expected}`);
    console.log(`    got      ${failure.got}`);
    if (failure.note) console.log(`    note     ${failure.note}`);
  }
  process.exitCode = 1;
}
