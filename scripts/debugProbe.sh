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
  lldb="$bin/lldb.exe"; dap="$bin/lldb-dap.exe"
  "$bin/llvm-readobj.exe" --coff-imports "$bin/liblldb.dll" | grep -iE '^ *Name: .*(python|dll)' | sort -u
  ls -d /c/hostedtoolcache/windows/Python/*/x64/python3*.dll
  "$bin/llvm-pdbutil.exe" dump --files "out.pdb" 2>&1 | grep -i steps | head
  "$bin/llvm-pdbutil.exe" dump --symbols "out.pdb" 2>&1 | grep -iE 'steps[._].*double' -A4 | head
  time choco install python310 -y --no-progress 2>&1 | tail -4
  ls -d /c/Python310/python3*.dll
  export PATH="/c/Python310:$PATH"
else
  lldb=$(ls /usr/bin/lldb-[0-9]* | tail -1); dap=$(ls /usr/bin/lldb-dap-[0-9]* | tail -1)
  $(ls /usr/bin/llvm-dwarfdump-* | tail -1) --name=steps.double out | head -40
  $(ls /usr/bin/llvm-dwarfdump-* | tail -1) --debug-info out | grep -A12 'DW_TAG_compile_unit' | head -30
fi
timeout 30 "$dap" --help 2>&1 | head -3; echo "lldb-dap: ${PIPESTATUS[0]}"
timeout 90 "$lldb" --batch -o 'breakpoint set -f main.blood -l 5' -o run -o bt -o 'frame variable' -o 'image lookup -v -n steps.double' -o 'image list' "out$suffix" 2>&1 | head -80
exit 0
