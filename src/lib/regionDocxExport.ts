/**
 * Експорт плану реагування на область за шаблоном
 * `template/region_accident-response-plan.docx`.
 *
 * Особливості шаблону:
 * - `{region}` на першій сторінці заповнюється доменним підписом області;
 * - блок лікарні — заголовок «КОНТАКТНИЙ ЛИСТ ЛІКАРНІ», таблиця та рядок
 *   «Складено\перевірено {status_date} {created_by_medic}» — повторюється
 *   для кожного активного закладу, відібраного за вибраною областю.
 *
 * Шаблон не змінюється на диску: перед рендерингом у `word/document.xml`
 * тимчасово додаються теги циклу `{#facilities}` / `{/facilities}` навколо
 * цього блоку. Це дозволяє використовувати наявний файл без ручного
 * редагування Word.
 */

import PizZip from 'pizzip';
import { saveAs } from 'file-saver';
import type { FacilityRecord, FacilitySchema } from '../types';
import {
  extractFacilityData,
  loadLocalTemplate,
  type FacilityTemplateData,
} from './docxExport';
import { createDocxDocumentFromZip } from './docxTemplate';
import { readFacilityRegion } from './facilityRegion';
import { todayIso } from './format';
import {
  DocxImagePack,
  FALLBACK_TXBX_RE,
  SHAPE_BLOCK_RE,
  TXBX_CONTENT_RE,
  drawingRun,
  ensurePicSupport,
  fitInto,
  runsText,
  shapeInnerBoxMm,
} from './docxImage';
import type { PngImage } from './docxImage';

const CONTACT_SHEET_TITLE = 'КОНТАКТНИЙ ЛИСТ ЛІКАРНІ';
const SIGNATURE_TITLE = 'Складено\\перевірено';
const LOOP_OPEN = '{#facilities}';
const LOOP_CLOSE = '{/facilities}';

export interface RegionTemplateData {
  current_year: string;
  region: string;
  facilities: FacilityTemplateData[];
}

export interface ExportRegionPlanOptions {
  /** Доменний підпис вибраної області (не код домену). */
  region: string;
  /** Заклади, відібрані за вибраною областю. */
  facilities: FacilityRecord[];
  /** Схема шару — потрібна для перетворення кодів області на підписи. */
  schema?: FacilitySchema | null;
  /** Шлях до локального шаблону .docx. */
  templatePath: string;
  /**
   * PNG-підпис медика для фігури `sign` (за іменем created_by_medic закладу).
   * Без нього фігура лишається порожньою.
   */
  resolveSignature?: RegionSignatureResolver;
}

/** Пошук PNG-підпису за іменем медика. */
export type RegionSignatureResolver = (
  medicName: string,
) => PngImage | null | Promise<PngImage | null>;

/** Готує дані для шаблону плану області. */
export function prepareRegionTemplateData(
  region: string,
  facilities: FacilityRecord[],
  schema?: FacilitySchema | null,
): RegionTemplateData {
  const first = facilities[0];
  const regionLabel = (first ? readFacilityRegion(first, schema) : '') || region;

  return {
    current_year: String(new Date().getFullYear()),
    region: regionLabel,
    // status_date і created_by_medic беруться з атрибутів кожного закладу
    // в extractFacilityData(), бо рядок підпису повторюється в циклі.
    facilities: facilities.map((facility) => extractFacilityData(facility)),
  };
}

/**
 * Додає цикл Docxtemplater навколо повного блоку лікарні:
 * заголовок «КОНТАКТНИЙ ЛИСТ ЛІКАРНІ», таблиця та рядок
 * «Складено\перевірено {status_date} {created_by_medic}».
 */
function injectFacilityLoop(zip: PizZip): void {
  const documentFile = zip.file('word/document.xml');
  if (!documentFile) {
    throw new Error('У шаблоні немає word/document.xml.');
  }

  let xml = documentFile.asText();
  if (xml.includes(LOOP_OPEN)) return;

  const marker = xml.indexOf(CONTACT_SHEET_TITLE);
  if (marker === -1) {
    throw new Error(
      `У шаблоні не знайдено таблицю «${CONTACT_SHEET_TITLE}». Перевірте файл шаблону.`,
    );
  }

  const before = xml.slice(0, marker);
  const headingStart = Math.max(
    before.lastIndexOf('<w:p '),
    before.lastIndexOf('<w:p>'),
  );
  const tableEnd = xml.indexOf('</w:tbl>', marker);
  if (headingStart === -1 || tableEnd === -1) {
    throw new Error('Не вдалося визначити межі таблиці контактного листа у шаблоні.');
  }

  // Рядок «Складено\перевірено …» стоїть після таблиці й теж має
  // повторюватися для кожної лікарні разом із заголовком і таблицею.
  const signatureMarker = xml.indexOf(SIGNATURE_TITLE, tableEnd);
  if (signatureMarker === -1) {
    throw new Error(
      `У шаблоні не знайдено рядок «${SIGNATURE_TITLE}». Перевірте файл шаблону.`,
    );
  }
  const signatureEnd = xml.indexOf('</w:p>', signatureMarker);
  if (signatureEnd === -1) {
    throw new Error(`Не вдалося визначити межу рядка «${SIGNATURE_TITLE}» у шаблоні.`);
  }

  const blockEnd = signatureEnd + '</w:p>'.length;
  const tagParagraph = (value: string) =>
    `<w:p><w:r><w:t xml:space="preserve">${value}</w:t></w:r></w:p>`;

  xml =
    xml.slice(0, headingStart) +
    tagParagraph(LOOP_OPEN) +
    xml.slice(headingStart, blockEnd) +
    tagParagraph(LOOP_CLOSE) +
    xml.slice(blockEnd);

  zip.file('word/document.xml', xml);
}

/**
 * Вставляє PNG-підписи у фігури `sign` уже відрендереного документа
 * (після розгортання циклу Docxtemplater фігури йдуть у порядку закладів).
 * Для кожної фігури бере наступний підпис з масиву; якщо підпису немає —
 * текст `sign` прибирається, лишається порожня фігура.
 */
function injectSignaturesInOrder(zip: PizZip, signatures: (PngImage | null)[]): boolean {
  const documentFile = zip.file('word/document.xml');
  const relsFile = zip.file('word/_rels/document.xml.rels');
  if (!documentFile || !relsFile) return false;

  const pack = new DocxImagePack(zip, relsFile.asText());
  let xml = documentFile.asText();
  let cursor = 0;

  xml = xml.replace(SHAPE_BLOCK_RE, (shape) => {
    const txbx = shape.match(TXBX_CONTENT_RE);
    if (!txbx) return shape;
    if (runsText(txbx[0]).trim() !== 'sign') return shape;
    const signature = signatures[cursor] ?? null;
    cursor += 1;
    if (!signature) {
      return shape.replace(txbx[0], '<w:txbxContent><w:p><w:r><w:t></w:t></w:r></w:p></w:txbxContent>');
    }
    const box = shapeInnerBoxMm(shape);
    if (!box) return shape;
    const fit = fitInto(box.maxW, box.maxH, signature.width, signature.height);
    if (!fit) return shape;
    const img = pack.addPng(signature.bytes, fit.drawW, fit.drawH);
    return shape.replace(
      txbx[0],
      () => `<w:txbxContent><w:p>${drawingRun(img.relId, img.docPrId, img.widthEmu, img.heightEmu)}</w:p></w:txbxContent>`,
    );
  });

  // VML-fallback тієї ж фігури: текст `sign` прибирається завжди.
  xml = xml.replace(FALLBACK_TXBX_RE, (m, open: string, close: string) => {
    if (runsText(m).trim() !== 'sign') return m;
    return `${open}<w:p><w:r><w:t></w:t></w:r></w:p>${close}`;
  });

  if (cursor === 0) return false;

  xml = ensurePicSupport(xml, zip);
  pack.commit();
  zip.file('word/document.xml', xml);
  return true;
}

/**
 * Завантажує шаблон, повторює контактні листи для кожного закладу
 * та зберігає готовий DOCX.
 */
export async function exportRegionResponsePlan({
  region,
  facilities,
  schema,
  templatePath,
  resolveSignature,
}: ExportRegionPlanOptions): Promise<void> {
  if (facilities.length === 0) {
    throw new Error('Для вибраної області немає медичних закладів.');
  }

  const templateBuffer = await loadLocalTemplate(templatePath);
  const zip = new PizZip(templateBuffer);
  injectFacilityLoop(zip);

  const data = prepareRegionTemplateData(region, facilities, schema);
  const doc = createDocxDocumentFromZip(zip);
  doc.render(data);

  // Підписи медиків — у порядку закладів (як розгортає цикл).
  const signatures: (PngImage | null)[] = resolveSignature
    ? await Promise.all(
        data.facilities.map((facility) =>
          Promise.resolve(resolveSignature(facility.created_by_medic)).catch((error) => {
            console.warn('Не вдалося завантажити підпис медика:', facility.created_by_medic, error);
            return null;
          }),
        ),
      )
    : data.facilities.map(() => null);

  injectSignaturesInOrder(zip, signatures);

  const blob = zip.generate({
    type: 'blob',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });

  const safeRegion = region
    .replace(/[\\/:*?"<>|]+/g, '')
    .replace(/\s+/g, '_')
    .trim();
  const filename = `CASEVAC_plan_${safeRegion || 'region'}_${todayIso()}.docx`;
  saveAs(blob, filename);
}
