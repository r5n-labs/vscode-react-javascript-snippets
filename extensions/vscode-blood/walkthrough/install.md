# Install Blood

The extension uses the Blood compiler on your computer. It does not contain or download one.

After the installation this command prints the version:

```sh
blood --version
```

The extension looks for `blood` on your `PATH` and in the folder of its installer, which is `~/.blood/bin`, or `%LOCALAPPDATA%\Programs\Blood\bin` on Windows. If yours is in another place, write its absolute path into the setting `bloodTools.path`.

Blood has releases for macOS on Apple silicon and for Linux. Its release for Windows on x86-64 is experimental, and the extension is not tested with it yet. It has a [guide of its own](https://github.com/anomalyco/blood/blob/HEAD/docs/windows-bootstrap.md#install-it).
