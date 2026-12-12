// pnpm run이 넘기는 맨 앞 구분자 --를 뺀 스크립트 인자
export function scriptArgs(argv: readonly string[] = process.argv.slice(2)): string[] {
  return argv[0] === '--' ? argv.slice(1) : [...argv];
}
