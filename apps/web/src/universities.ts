export interface SaudiUniversity {
  readonly id: string;
  readonly name: string;
  readonly shortName: string;
  readonly city: string;
  readonly logo: string;
}

export const SAUDI_UNIVERSITIES: readonly SaudiUniversity[] = [
  {
    id: 'ksu',
    name: 'جامعة الملك سعود',
    shortName: 'الملك سعود',
    city: 'الرياض',
    logo: '/universities/ksu.png',
  },
  {
    id: 'kfupm',
    name: 'جامعة الملك فهد للبترول والمعادن',
    shortName: 'البترول والمعادن',
    city: 'الظهران',
    logo: '/universities/kfupm.png',
  },
  {
    id: 'kau',
    name: 'جامعة الملك عبدالعزيز',
    shortName: 'الملك عبدالعزيز',
    city: 'جدة',
    logo: '/universities/kau.svg',
  },
  {
    id: 'imamu',
    name: 'جامعة الإمام محمد بن سعود الإسلامية',
    shortName: 'الإمام محمد بن سعود',
    city: 'الرياض',
    logo: '/universities/imamu.png',
  },
  {
    id: 'pnu',
    name: 'جامعة الأميرة نورة بنت عبدالرحمن',
    shortName: 'الأميرة نورة',
    city: 'الرياض',
    logo: '/universities/pnu.svg',
  },
  {
    id: 'uqu',
    name: 'جامعة أم القرى',
    shortName: 'أم القرى',
    city: 'مكة المكرمة',
    logo: '/universities/uqu.png',
  },
  {
    id: 'kfu',
    name: 'جامعة الملك فيصل',
    shortName: 'الملك فيصل',
    city: 'الأحساء',
    logo: '/universities/kfu.png',
  },
  {
    id: 'kku',
    name: 'جامعة الملك خالد',
    shortName: 'الملك خالد',
    city: 'أبها',
    logo: '/universities/kku.png',
  },
  {
    id: 'iau',
    name: 'جامعة الإمام عبدالرحمن بن فيصل',
    shortName: 'الإمام عبدالرحمن',
    city: 'الدمام',
    logo: '/universities/iau.svg',
  },
  {
    id: 'qu',
    name: 'جامعة القصيم',
    shortName: 'القصيم',
    city: 'القصيم',
    logo: '/universities/qu.svg',
  },
  {
    id: 'taibahu',
    name: 'جامعة طيبة',
    shortName: 'طيبة',
    city: 'المدينة المنورة',
    logo: '/universities/taibahu.svg',
  },
  {
    id: 'tu',
    name: 'جامعة الطائف',
    shortName: 'الطائف',
    city: 'الطائف',
    logo: '/universities/tu.png',
  },
  {
    id: 'psu',
    name: 'جامعة الأمير سلطان',
    shortName: 'الأمير سلطان',
    city: 'الرياض',
    logo: '/universities/psu.png',
  },
  {
    id: 'kaust',
    name: 'جامعة الملك عبدالله للعلوم والتقنية',
    shortName: 'كاوست',
    city: 'ثول',
    logo: '/universities/kaust.svg',
  },
  {
    id: 'seu',
    name: 'الجامعة السعودية الإلكترونية',
    shortName: 'السعودية الإلكترونية',
    city: 'الرياض',
    logo: '/universities/seu.png',
  },
];

const BY_ID = new Map<string, SaudiUniversity>(SAUDI_UNIVERSITIES.map((u) => [u.id, u]));

export function getUniversityById(id?: string | null): SaudiUniversity | undefined {
  if (!id) return undefined;
  return BY_ID.get(id);
}
