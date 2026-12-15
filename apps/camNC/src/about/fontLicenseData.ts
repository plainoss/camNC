import notice from '../../../../packages/ui/THIRD_PARTY_NOTICES.md?raw';
import robotoFlexOfl from '../../../../packages/ui/licenses/Roboto-Flex-OFL-1.1.txt?raw';
import robotoMonoOfl from '../../../../packages/ui/licenses/Roboto-Mono-OFL-1.1.txt?raw';

const base = '/licenses/fonts/';

/** Notices and licenses for the self-hosted variable fonts bundled by @wbcnc/ui. */
export const fontDistribution = {
  notice,
  noticeUrl: `${base}THIRD_PARTY_NOTICES.md`,
};

export const fontLicenses = [
  {
    id: 'roboto-flex',
    name: 'Roboto Flex',
    description:
      'Self-hosted variable UI typeface (@fontsource-variable/roboto-flex 5.3.2). Copyright 2017 The Roboto Flex Project Authors.',
    license: 'SIL Open Font License 1.1',
    text: robotoFlexOfl,
    url: `${base}Roboto-Flex-OFL-1.1.txt`,
  },
  {
    id: 'roboto-mono',
    name: 'Roboto Mono',
    description:
      'Self-hosted variable monospace typeface (@fontsource-variable/roboto-mono 5.3.1). Copyright 2015 The Roboto Mono Project Authors.',
    license: 'SIL Open Font License 1.1',
    text: robotoMonoOfl,
    url: `${base}Roboto-Mono-OFL-1.1.txt`,
  },
] as const;
