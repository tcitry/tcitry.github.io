declare module '../dist/route-redirects.json' {
  const redirects: Record<string, string>;
  export default redirects;
}

declare module '../dist/route-retirements.json' {
  const retirements: Record<string, number>;
  export default retirements;
}
