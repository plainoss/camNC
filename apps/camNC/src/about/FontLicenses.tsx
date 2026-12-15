import { FullText, LicenseCard, linkClass } from './licenseParts';
import { fontDistribution, fontLicenses } from './fontLicenseData';

/** Notices and SIL OFL-1.1 licenses for the bundled self-hosted fonts. */
export function FontLicenses() {
  return (
    <section aria-labelledby="font-licenses-title">
      <h2 id="font-licenses-title" className="text-xl font-semibold">
        Bundled font licenses
      </h2>
      <p className="mt-2 text-sm text-muted-foreground">
        camNC bundles the self-hosted Roboto Flex and Roboto Mono variable fonts under the SIL Open Font License 1.1.
      </p>
      <ul className="mt-3 space-y-2">
        <li>
          <a className={linkClass} href={fontDistribution.noticeUrl} download>
            Download bundled font notices
          </a>
        </li>
      </ul>
      <FullText name="bundled font notices" text={fontDistribution.notice} />
      <div className="mt-4 space-y-4">
        {fontLicenses.map(dependency => (
          <LicenseCard key={dependency.id} dependency={dependency} />
        ))}
      </div>
    </section>
  );
}
