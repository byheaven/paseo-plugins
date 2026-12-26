export function summarizeShellCommand(line: string): { label: string; highRisk: boolean };
export function parseShellCommands(line: string, allowRedirects?: boolean): Array<{
  exe: string;
  args: string[];
  sudo: boolean;
} | null> | null;
