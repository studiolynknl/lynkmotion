import { useStrings } from '../../strings/index.ts';

export function Wordmark() {
  const { appName } = useStrings();
  return <span className="t-wordmark">{appName}</span>;
}
