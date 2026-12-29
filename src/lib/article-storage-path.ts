// These public URLs changed during the language documentation reorganization.
// Keep the article state keyed to the original pathname so existing rows remain usable.
const legacyPaths = new Map<string, string>([
  ["/docs/Frontend/Flutter/00-overview/", "/docs/Flutter/00-overview/"],
  ["/docs/Linux/Golang/00-overview/", "/docs/Golang/00-overview/"],
  ["/docs/Linux/Golang/code-style/", "/docs/Golang/%E4%BB%A3%E7%A0%81%E8%A7%84%E8%8C%83/"],
  ["/docs/Linux/Golang/command-line/", "/docs/Golang/%E5%91%BD%E4%BB%A4%E8%A1%8C/"],
  ["/docs/Linux/Golang/language-basics/", "/docs/Golang/%E8%AF%AD%E8%A8%80%E5%9F%BA%E7%A1%80/"],
  ["/docs/Linux/Golang/make/", "/docs/Golang/make/"],
  ["/docs/Linux/Golang/standard-library/", "/docs/Golang/%E6%A0%87%E5%87%86%E5%BA%93/"],
  ["/docs/Linux/Python/00-overview/", "/docs/Python/00-overview/"],
  ["/docs/Linux/Python/language-basics/abc/", "/docs/Python/%E8%AF%AD%E8%A8%80%E5%9F%BA%E7%A1%80/abc/"],
  ["/docs/Linux/Python/language-basics/async-await/", "/docs/Python/%E8%AF%AD%E8%A8%80%E5%9F%BA%E7%A1%80/async-%E5%92%8C-await/"],
  ["/docs/Linux/Python/language-basics/asyncio/", "/docs/Python/%E8%AF%AD%E8%A8%80%E5%9F%BA%E7%A1%80/asyncio/"],
  ["/docs/Linux/Python/language-basics/call-method/", "/docs/Python/%E8%AF%AD%E8%A8%80%E5%9F%BA%E7%A1%80/__call__/"],
  ["/docs/Linux/Python/language-basics/typing/", "/docs/Python/%E8%AF%AD%E8%A8%80%E5%9F%BA%E7%A1%80/typing/"],
  ["/docs/Linux/Python/language-basics/yield/", "/docs/Python/%E8%AF%AD%E8%A8%80%E5%9F%BA%E7%A1%80/yield/"],
  ["/docs/Linux/Python/mypy/", "/docs/Python/mypy/"],
  ["/docs/Linux/Python/numpy/", "/docs/Python/Numpy/"],
  ["/docs/Linux/Python/pandas/", "/docs/Python/Pandas/"],
  ["/docs/Linux/Python/poetry/", "/docs/Python/Poetry-%E4%BD%BF%E7%94%A8/"],
  ["/docs/Linux/Python/pypi-versioning/", "/docs/Python/PyPI-Package-%E7%89%88%E6%9C%AC%E5%8F%B7%E8%A7%84%E8%8C%83/"],
  ["/docs/Linux/Python/python-black-magic/", "/docs/Python/python-black-magic/"],
  ["/docs/Linux/Python/python-code-style/", "/docs/Python/python-code-style/"],
  ["/docs/Linux/Python/python-concurrency-and-parallelism/", "/docs/Python/python-concurrency-and-parallelism/"],
  ["/docs/Linux/Python/python-ml-toolkits/", "/docs/Python/python-ml-toolkits/"],
  ["/docs/Linux/Python/twine-packaging/", "/docs/Python/twine-%E6%89%93%E5%8C%85/"],
  ["/docs/Linux/Python/visualization-tools/", "/docs/Python/%E5%8F%AF%E8%A7%86%E5%8C%96%E5%B7%A5%E5%85%B7/"],
  ["/docs/Linux/Rust/00-overview/", "/docs/Rust/00-overview/"],
  ["/docs/Linux/Rust/command-line/", "/docs/Rust/%E5%91%BD%E4%BB%A4%E8%A1%8C/"],
  ["/docs/Linux/Rust/language-basics/", "/docs/Rust/%E8%AF%AD%E8%A8%80%E5%9F%BA%E7%A1%80/"],
  ["/docs/Linux/c-cpp/00-overview/", "/docs/C-C%2B%2B/00-overview/"],
  ["/docs/Linux/c-cpp/c-standard-library/", "/docs/C-C%2B%2B/C-%E6%A0%87%E5%87%86%E5%BA%93/"],
  ["/docs/Linux/c-cpp/c/", "/docs/C-C%2B%2B/C/"],
  ["/docs/Linux/c-cpp/cpp-basics/", "/docs/C-C%2B%2B/cpp-basics/"],
  ["/docs/Linux/c-cpp/cpp-standard-library/", "/docs/C-C%2B%2B/cpp-standard-library/"],
  ["/docs/Linux/c-cpp/system-calls/", "/docs/C-C%2B%2B/%E7%B3%BB%E7%BB%9F%E8%B0%83%E7%94%A8/"],
]);

export function articleStoragePath(pathname: string): string {
  return legacyPaths.get(pathname) ?? pathname;
}
