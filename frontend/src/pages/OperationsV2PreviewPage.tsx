import OperationsV2Prototype from '../components/operations-v2/OperationsV2Prototype';

/**
 * Deliberately isolated UI study. App.tsx only exposes it in development or
 * the local `ops-preview` review build; it never ships in normal production
 * builds and does not import live queries or mutations.
 */
export default function OperationsV2PreviewPage() {
  return <OperationsV2Prototype />;
}
