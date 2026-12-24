#!/usr/bin/env bash
# Temporary: shows what lldb knows about a Blood program on the runners.
set -x
root="$RUNNER_TEMP/probe"; mkdir -p "$root/steps"; cd "$root/steps" || exit
printf 'Package {\n    name: "steps"\n    version: "0.1.0"\n    entry: "steps.main"\n}\n' > package.blood
printf 'namespace steps\n\nfn double(n: u8) -> u8 {\n    let twice = n * 2\n    twice + 1\n}\n\nfn main() -> u8 {\n    let start: u8 = 20\n    let result = double(start)\n    result - 41\n}\n' > main.blood
export BLOOD_TOOLCHAIN_AUTO=0
suffix=''; [ "$RUNNER_OS" = Windows ] && suffix='.exe'
blood build steps.main --dev --symbols -o "../out$suffix" --db ../db; cd ..
if [ "$RUNNER_OS" = Windows ]; then
  bin='/c/Program Files/LLVM/bin'
  "$bin/llvm-pdbutil.exe" dump -l out.pdb 2>&1 | grep -aE '\.(blood|c|cpp|asm)' | sort | uniq -c | sort -rn | head -5
  echo "names of .blood files in the pdb: $(grep -aoc '\.blood' out.pdb), in the exe: $(grep -aoc '\.blood' out.exe)"
  "$bin/llvm-pdbutil.exe" dump --publics out.pdb 2>&1 | grep -aE 'steps' | head -4
  "$bin/lldb-dap.exe" --help > /dev/null; echo "lldb-dap: $?"
else
  lldb=$(ls /usr/bin/lldb-[0-9]* | tail -1); dump=$(ls /usr/bin/llvm-dwarfdump-* | tail -1)
  "$dump" --name=steps.double --show-children out | head -40
  printf 'namespace steps\n\nfn main() -> u8 {\n    let xs: Vec<u8> = [1, 2]\n    let n = xs.len()\n    if n == 2 { 0 } else { 1 }\n}\n' > steps/main.blood
  (cd steps && blood build steps.main --dev --symbols -o ../step --db ../db)
  for avoid in '^std\.' '^(blood\$)?std\.'; do
    timeout 60 "$lldb" --batch -o "settings set target.process.thread.step-avoid-regexp $avoid" -o 'settings show target.process.thread.step-avoid-regexp' \
      -o 'breakpoint set -f main.blood -l 5' -o run -o 'thread step-in' -o bt step 2>&1 | grep -E 'avoid-regexp|frame #0'
  done
fi
exit 0
