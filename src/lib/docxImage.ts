/**
 * Спільні OOXML-хелпери для вставки PNG-зображень у DOCX.
 * Працюють поверх PizZip, без нових залежностей.
 */
import type PizZip from 'pizzip';

/** 1 мм в EMU. */
export const EMU_PER_MM = 36000;

/** Неймспейс DrawingML-картинок. */
export const PIC_NAMESPACE = 'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';

/** Вбудований ран `{sign}` (старі шаблони). */
export const SIGN_TAG_RE =
  /<w:r\b[^>]*>(?:(?!<\/w:r>)[\s\S])*?<w:t>\{\s*sign\s*\}<\/w:t>(?:(?!<\/w:r>)[\s\S])*?<\/w:r>/g;

/** Текстова фігура Word (текстове поле). */
export const SHAPE_BLOCK_RE = /<wps:wsp>[\s\S]*?<\/wps:wsp>/g;

/** Вміст текстового поля фігури. */
export const TXBX_CONTENT_RE = /<w:txbxContent>[\s\S]*?<\/w:txbxContent>/;

/** Текстовий ран всередині вмісту. */
export const TEXT_RUN_RE = /<w:t[^>]*>([^<]*)<\/w:t>/g;

/** VML-fallback тієї ж фігури (Word ≤2007). Глобальний — fallback може повторюватись у циклі. */
export const FALLBACK_TXBX_RE = /(<v:textbox>\s*<w:txbxContent>)[\s\S]*?(<\/w:txbxContent>\s*<\/v:textbox>)/g;

/** Внутрішні поля фігури за замовчуванням, EMU. */
export const DEFAULT_INSETS_EMU = { l: 91440, t: 45720, r: 91440, b: 45720 };

/** Мінімальні дані картинки: байти PNG та розміри в пікселях. */
export interface PngImage {
  bytes: ArrayBuffer;
  width: number;
  height: number;
}

/** Розміщене зображення: зв'язок і розміри в EMU. */
export interface PlacedImage {
  relId: string;
  docPrId: number;
  widthEmu: number;
  heightEmu: number;
}

/** Інлайн-картинка DrawingML фіксованого розміру. */
export function drawingRun(relId: string, docPrId: number, widthEmu: number, heightEmu: number): string {
  return (
    `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">` +
    `<wp:extent cx="${widthEmu}" cy="${heightEmu}"/>` +
    `<wp:docPr id="${docPrId}" name="Підпис"/>` +
    `<wp:cNvGraphicFramePr/>` +
    `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
    `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:nvPicPr><pic:cNvPr id="${docPrId}" name="Підпис"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${widthEmu}" cy="${heightEmu}"/>` +
    `</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
    `</pic:pic></a:graphicData></a:graphic>` +
    `</wp:inline></w:drawing></w:r>`
  );
}

/** Вписати прямокутник зі співвідношенням сторін у рамку, мм. */
export function fitInto(
  maxW: number,
  maxH: number,
  imgW: number,
  imgH: number,
): { drawW: number; drawH: number } | null {
  if (maxW <= 0 || maxH <= 0 || imgW <= 0 || imgH <= 0) return null;
  const aspect = imgW / imgH;
  const drawH = Math.min(maxH, maxW / aspect);
  return { drawW: drawH * aspect, drawH };
}

/** Габарити фігури мінус внутрішні поля, мм. */
export function shapeInnerBoxMm(shapeBlock: string): { maxW: number; maxH: number } | null {
  const ext = shapeBlock.match(/<a:ext cx="(\d+)" cy="(\d+)"\/>/);
  if (!ext) return null;
  const bodyPr = shapeBlock.match(/<wps:bodyPr[^>]*>/)?.[0] ?? '';
  const inset = (name: 'lIns' | 'tIns' | 'rIns' | 'bIns', fallback: number): number => {
    const m = bodyPr.match(new RegExp(`${name}="(\\d+)"`));
    return m ? Number(m[1]) : fallback;
  };
  return {
    maxW:
      (Number(ext[1]) - inset('lIns', DEFAULT_INSETS_EMU.l) - inset('rIns', DEFAULT_INSETS_EMU.r)) / EMU_PER_MM,
    maxH:
      (Number(ext[2]) - inset('tIns', DEFAULT_INSETS_EMU.t) - inset('bIns', DEFAULT_INSETS_EMU.b)) / EMU_PER_MM,
  };
}

/** Зібраний текст усіх ранів фрагмента (знаходить тег попри розбиття на рани). */
export function runsText(fragment: string): string {
  return [...fragment.matchAll(TEXT_RUN_RE)].map((m) => m[1]).join('');
}

/** Екранування тексту для вставки в XML. */
export function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Рендер плоских текстових тегів `{key}` / `{ key }` за словником.
 * Невідомі ключі → порожній рядок (як nullGetter у Docxtemplater).
 */
export function renderTextTags(template: string, scope: Record<string, unknown>): string {
  return template.replace(/\{\s*([A-Za-z_][\w.]*)\s*\}/g, (_match, key: string) => {
    const parts = String(key).split('.');
    let value: unknown = scope;
    for (const part of parts) {
      if (value === null || value === undefined) return '';
      value = (value as Record<string, unknown>)[part];
    }
    if (value === undefined || value === null) return '';
    return escapeXml(String(value));
  });
}

/**
 * Пакет картинок документа: кладе PNG у `word/media/`, дописує зв'язки.
 * relId унікальні в межах документа. `commit()` записує rels назад у zip.
 */
export class DocxImagePack {
  private mediaIndex = 0;
  private relsOut: string | null = null;
  private readonly nextRelId: number;

  constructor(
    private readonly zip: PizZip,
    relsXml: string,
  ) {
    const usedIds = [...relsXml.matchAll(/Id="rId(\d+)"/g)].map((m) => Number(m[1]));
    this.nextRelId = usedIds.length > 0 ? Math.max(...usedIds) + 1 : 1;
  }

  addPng(bytes: ArrayBuffer, drawWmm: number, drawHmm: number): PlacedImage {
    const relId = `rId${this.nextRelId + this.mediaIndex}`;
    const target = `media/sign${this.mediaIndex}.png`;
    this.zip.file(`word/${target}`, bytes);
    const base = this.relsOut ?? this.readRels();
    this.relsOut = base.replace(
      '</Relationships>',
      `<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${target}"/></Relationships>`,
    );
    const placed: PlacedImage = {
      relId,
      docPrId: 1000 + this.mediaIndex,
      widthEmu: Math.round(drawWmm * EMU_PER_MM),
      heightEmu: Math.round(drawHmm * EMU_PER_MM),
    };
    this.mediaIndex += 1;
    return placed;
  }

  commit(): void {
    if (this.relsOut !== null) {
      this.zip.file('word/_rels/document.xml.rels', this.relsOut);
    }
  }

  private readRels(): string {
    const file = this.zip.file('word/_rels/document.xml.rels');
    if (!file) throw new Error('У шаблоні немає word/_rels/document.xml.rels.');
    return file.asText();
  }
}

/** Додати xmlns:pic до кореня та PNG-тип у [Content_Types], якщо їх немає. */
export function ensurePicSupport(xml: string, zip: PizZip): string {
  if (!xml.includes('xmlns:pic')) {
    xml = xml.replace('<w:document', `<w:document ${PIC_NAMESPACE}`);
  }
  const contentTypesFile = zip.file('[Content_Types].xml');
  if (contentTypesFile) {
    const contentTypes = contentTypesFile.asText();
    if (!contentTypes.includes('Extension="png"')) {
      zip.file(
        '[Content_Types].xml',
        contentTypes.replace('</Types>', '<Default Extension="png" ContentType="image/png"/></Types>'),
      );
    }
  }
  return xml;
}
