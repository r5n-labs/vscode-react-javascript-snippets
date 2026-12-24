#!/usr/bin/env bash
# Temporary: shows what lldb knows about a Blood program on the runners.
set -x
root="$RUNNER_TEMP/probe"; mkdir -p "$root/steps"; cd "$root/steps" || exit
printf 'Package {\n    name: "steps"\n    version: "0.1.0"\n    entry: "steps.main"\n}\n' > package.blood
printf 'namespace steps\n\nfn double(n: u8) -> u8 {\n    let twice = n * 2\n    twice + 1\n}\n\nfn main() -> u8 {\n    let start: u8 = 20\n    let result = double(start)\n    result - 41\n}\n' > main.blood
export BLOOD_TOOLCHAIN_AUTO=0
suffix=''; [ "$RUNNER_OS" = Windows ] && suffix='.exe'
blood build steps.main --dev --symbols -o "../out$suffix" --db ../db; cd ..
ls -la . /usr/bin/*lldb* /usr/bin/llvm-dwarfdump* 2>/dev/null
lldb=$(command -v lldb-18 || command -v lldb); dump=$(command -v llvm-dwarfdump-18 || command -v llvm-dwarfdump)
command -v lldb-dap lldb-dap-18
timeout 30 "$lldb" --version; echo "lldb: $?"
timeout 20 lldb-dap --help 2>&1 | head -5; echo "lldb-dap: ${PIPESTATUS[0]}"
command -v llvm-readobj && llvm-readobj --sections "out$suffix" | grep -E 'Name:'
"$dump" --name=steps.double "out$suffix" | head -40
timeout 60 "$lldb" --batch -o 'breakpoint set -f main.blood -l 5' -o run -o bt -o 'frame variable' -o 'image lookup -v -n steps.double' "out$suffix" 2>&1 | head -80
exit 0
