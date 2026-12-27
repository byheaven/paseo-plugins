export function summarizeShellCommand(line: string): { label: string; highRisk: boolean };
export function parseShellCommands(line: string, mode?: "summary" | "dispatch"): Array<{
  exe: string;
  args: string[];
  sudo: boolean;
} | { error: string }>;
