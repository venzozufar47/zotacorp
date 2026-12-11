/* PDF Surat Peringatan — @react-pdf/renderer (bukan DOM). */

import { Document, Font, Image, Page, StyleSheet, Text, View } from "@react-pdf/renderer";
import { letterTitle, ownerRole, validityText } from "@/lib/coaching/letter";
import { formatDateID } from "@/lib/utils/date-formats";
import type { SpLetterView } from "@/lib/actions/sp-letter.actions";

// Pemenggalan bawaan memakai aturan bahasa Inggris ("sehing-ga"); matikan.
Font.registerHyphenationCallback((word) => [word]);

const s = StyleSheet.create({
  page: { paddingVertical: 34, paddingHorizontal: 54, fontSize: 10.5, lineHeight: 1.25, fontFamily: "Times-Roman" },
  title: { fontSize: 14, fontFamily: "Times-Bold", textAlign: "center", marginBottom: 4 },
  rule: { borderBottomWidth: 1.2, marginTop: 4, marginBottom: 8 },
  metaRow: { flexDirection: "row" },
  metaKey: { width: 100 },
  p: { marginTop: 5, textAlign: "justify" },
  heading: { fontFamily: "Times-Bold", marginTop: 9 },
  item: { flexDirection: "row", marginTop: 3 },
  marker: { width: 20 },
  itemBody: { flex: 1, textAlign: "justify" },
  bold: { fontFamily: "Times-Bold" },
  sigRow: { flexDirection: "row", justifyContent: "space-between", marginTop: 14 },
  sigCell: { width: "42%", alignItems: "center" },
  sigImg: { height: 56, width: 130, objectFit: "contain" },
  sigBand: { height: 60, width: "100%", alignItems: "center", justifyContent: "center" },
  approval: { fontSize: 9, textAlign: "center" },
  sigName: { borderTopWidth: 1, width: "100%", textAlign: "center", paddingTop: 3, fontFamily: "Times-Bold" },
});

function Item({ marker, children }: { marker: string; children: React.ReactNode }) {
  return (
    <View style={s.item}>
      <Text style={s.marker}>{marker}</Text>
      <View style={s.itemBody}>{children}</View>
    </View>
  );
}

function Signature({
  role,
  name,
  note,
  children,
}: {
  role: string;
  name: string;
  /** Keterangan kecil di bawah nama. */
  note?: string | null;
  children: React.ReactNode;
}) {
  return (
    <View style={s.sigCell}>
      <Text>{role}</Text>
      <View style={s.sigBand}>{children}</View>
      <Text style={s.sigName}>{name}</Text>
      {note ? <Text style={s.approval}>{note}</Text> : null}
    </View>
  );
}

/** `approvedAt` = waktu persetujuan koordinator yang sudah diformat; null = belum, kolomnya dikosongkan. */
export function SpLetterPdfDocument({ sp, approvedAt }: { sp: SpLetterView; approvedAt: string | null }) {
  const meta: [string, string][] = [
    ["Nama", sp.userName],
    ["Cabang", sp.branch ?? "-"],
    ["Tanggal terbit", formatDateID(sp.createdAt)],
    ["Berlaku sampai", sp.validUntil ? formatDateID(sp.validUntil) : "-"],
  ];
  if (sp.sopReference) meta.push(["Rujukan", sp.sopReference]);

  return (
    <Document title={`${letterTitle(sp.level)} - ${sp.userName}`}>
      <Page size="A4" style={s.page}>
        <Text style={s.title}>{letterTitle(sp.level)}</Text>
        <View style={s.rule} />
        {meta.map(([k, v]) => (
          <View key={k} style={s.metaRow}>
            <Text style={s.metaKey}>{k}</Text>
            <Text style={s.itemBody}>: {v}</Text>
          </View>
        ))}
        <Text style={s.p}>{sp.letter.pembuka}</Text>

        <Text style={s.heading}>A. Dasar penerbitan</Text>
        {sp.letter.dasar.map((d, i) => (
          <Item key={i} marker={`${i + 1}.`}>
            <Text style={s.bold}>{d.judul}</Text>
            <Text>{d.uraian}</Text>
          </Item>
        ))}
        {sp.letter.bukti ? <Text style={s.p}>{sp.letter.bukti}</Text> : null}

        <Text style={s.heading}>B. Perbaikan yang diharapkan</Text>
        <Text style={s.p}>{sp.letter.perbaikan}</Text>

        <Text style={s.heading} minPresenceAhead={60}>C. Masa berlaku dan konsekuensi</Text>
        <Text style={s.p}>{validityText(sp.level)}</Text>
        {sp.letter.konsekuensi.slice(0, -1).map((k, i) => (
          <Item key={i} marker="•">
            <Text>{k}</Text>
          </Item>
        ))}

        {/* Butir terakhir dan tanda tangan satu blok: tanda tangan tidak pernah sendirian di halaman baru.
            Bagian lain boleh terpotong halaman, supaya surat panjang tidak ada yang hilang. */}
        <View wrap={false}>
          <Item marker="•">
            <Text>{sp.letter.konsekuensi.at(-1)}</Text>
          </Item>
          <View style={s.sigRow}>
            {sp.coordinatorName ? (
              <Signature
                role={sp.coordinatorRole}
                name={sp.coordinatorName}
                note={approvedAt && sp.coordinatorSignature ? `Disetujui lewat aplikasi, ${approvedAt}` : null}
              >
                {/* Gambar hanya tampil setelah disetujui. */}
                {approvedAt && sp.coordinatorSignature ? (
                  // eslint-disable-next-line jsx-a11y/alt-text
                  <Image style={s.sigImg} src={sp.coordinatorSignature} />
                ) : approvedAt ? (
                  <>
                    <Text style={s.approval}>Disetujui lewat aplikasi</Text>
                    <Text style={s.approval}>{approvedAt}</Text>
                  </>
                ) : null}
              </Signature>
            ) : (
              <View style={s.sigCell} />
            )}
            <Signature role={ownerRole(sp)} name={sp.ownerName}>
              {/* eslint-disable-next-line jsx-a11y/alt-text */}
              <Image style={s.sigImg} src={sp.ownerSignature!} />
            </Signature>
          </View>
        </View>
      </Page>
    </Document>
  );
}
