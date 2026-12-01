/**
 * A starting point for the terms of sale, inserted on the admin page. Every 【…】
 * is for the seller to fill in, and the whole should be checked by a lawyer or
 * accountant before taking real payments: it is a draft, not legal advice.
 */

/** How the site handles recordings and transcripts, as it is set up now (filled into section 6). */
export interface DataPractice {
  /** Recordings are deleted this many days after transcription (null: kept until the meeting is deleted). */
  retentionDays: number | null;
  /** A video is kept as audio only once transcribed. */
  videoAudioOnly: boolean;
  /** The company summaries are sent to (e.g. "Anthropic"); null: written on this site's own server. */
  summaryVendor: string | null;
}

/** A plan on sale, as the admin page holds it. */
export interface TermsPlan {
  name?: string;
  points: number;
  price: number;
  validDays: number;
}

export function termsTemplate(
  locale: "en" | "zh-TW",
  rates: { perMinute: number; perKInput: number; perKOutput: number },
  plans: TermsPlan[] = [],
  data: DataPractice = { retentionDays: null, videoAudioOnly: true, summaryVendor: null },
): string {
  const n = (x: number) => String(Number(x.toFixed(4)));
  const ok = plans.filter((p) => p.points > 0 && p.price > 0 && p.validDays > 0);
  const enPlans = ok.length
    ? ok.map((p) => `- ${p.name?.trim() || `${p.validDays}-day plan`}: NT$${p.price.toLocaleString("en")}, ${p.points.toLocaleString("en")} units to use within ${p.validDays} days.`).join("\n")
    : "- 【plan name】: NT$【price】, 【allowance】 units to use within 【days】 days.";
  const zhPlans = ok.length
    ? ok.map((p) => `- ${p.name?.trim() || `${p.validDays} 天方案`}：新台幣 ${p.price.toLocaleString("en")} 元，${p.validDays} 天內可使用 ${p.points.toLocaleString("en")} 額度。`).join("\n")
    : "- 【方案名稱】：新台幣【價格】元，【天數】天內可使用【額度】額度。";
  const enData = [
    data.retentionDays
      ? `Recordings are deleted automatically ${data.retentionDays} days after they are transcribed (you may choose a shorter period in Settings); transcripts and summaries are kept until you delete the meeting.`
      : "Recordings, transcripts and summaries are kept until you delete the meeting.",
    data.videoAudioOnly ? "A video you upload is used only for its sound: once it is transcribed, only the audio is kept." : "",
    data.summaryVendor
      ? `When a summary is written, the meeting's transcript, speaker names and title are sent to ${data.summaryVendor}, which writes it under its API terms; nothing else is sent.`
      : "Summaries are written on this site's own server; transcripts are not sent to anyone else for them.",
  ]
    .filter(Boolean)
    .join(" ");
  const zhData = [
    data.retentionDays
      ? `錄音檔會在轉錄完成 ${data.retentionDays} 天後自動刪除（您可以在「設定」選擇更短的期限）；逐字稿與摘要會保留到您刪除會議為止。`
      : "錄音、逐字稿與摘要會保留到您刪除會議為止。",
    data.videoAudioOnly ? "上傳的錄影檔只用於轉錄：轉錄完成後只保留聲音，不保留影片畫面。" : "",
    data.summaryVendor
      ? `產生摘要時，該場會議的逐字稿、發言者名稱與標題會送到 ${data.summaryVendor} 撰寫，並適用其 API 條款；不會送出其他資料。`
      : "摘要在本網站自己的伺服器上產生，逐字稿不會為此送往其他地方。",
  ]
    .filter(Boolean)
    .join("");
  if (locale === "en") {
    return `# Terms of sale and refund policy

Last updated: 【date】

## 1. Seller

- Seller: 【name or business name】 (business registration number 【number, if any】)
- Contact: 【email address】, 【phone number】
- Address: 【address】

## 2. What is sold

Fixed-period plans of this site's meeting transcription and summary service. A plan lets you use the service during its period, up to the allowance it includes:

${enPlans}

Within a plan, work uses its allowance as follows:

- **Transcription**: ${n(rates.perMinute)} units per minute of recording, counted by the second when the transcription finishes.
- **Summaries**: ${n(rates.perKInput)} units per 1,000 tokens the model reads and ${n(rates.perKOutput)} per 1,000 tokens it writes, counted when the summary finishes.

Work that fails uses nothing. Transcribing a recording again counts again. With several plans, the one ending first is used first. Rates may change; a change applies only to work started after it and is announced on this site.

## 3. Prices and payment

Prices are in New Taiwan dollars and include tax. Payment is made on ECPay's page by card, ATM transfer or convenience-store code; this site never receives card details. A plan starts as soon as ECPay confirms the payment.

## 4. Period of a plan

A plan runs from the day of payment to the end of its last day (Taiwan time). What is left of its allowance when it ends lapses and is not carried over. A plan does not renew by itself, and it cannot be transferred, exchanged for money or used for anything but this service.

## 5. Withdrawal and refunds

A plan is a service provided online that starts as soon as you pay. Under the Regulations Governing Reasonable Exceptions to the Application of the Right of Withdrawal in Distance Sales, **by agreeing to these terms before paying, you agree that the 7-day withdrawal period does not apply** once the plan has started.

Even so: 【for example: a plan bought within the last 【7】 days and not yet used can be refunded in full on request; a plan already used cannot be refunded】. Ask at 【email address】 with the order number. Refunds go back through the way you paid, within 【number】 working days.

## 6. Service

We aim to keep the service available but cannot promise it never stops. If it stops for 【more than 【period】】 because of us, 【what you offer, e.g. extending the plans running at the time by as long】.

${enData} More is in 【the privacy policy / link】. You are responsible for having the consent of the people you record.

## 7. Disputes

Contact us first at 【email address】. You may also call the consumer hotline 1950. These terms are governed by the laws of Taiwan (R.O.C.), with the 【court】 as the court of first instance.
`;
  }
  return `# 購買條款與退款政策

最後更新：【日期】

## 一、賣方資訊

- 賣方：【姓名或商號名稱】（統一編號：【若有】）
- 聯絡方式：【Email】、【電話】
- 地址：【地址】

## 二、販售內容

本網站會議轉錄與摘要服務的固定期間方案。購買方案後，您可以在方案期間內、於方案所含的使用額度內使用本服務：

${zhPlans}

方案期間內，各項工作依下列方式使用額度：

- **轉錄**：每分鐘錄音使用 ${n(rates.perMinute)} 額度，依錄音秒數計算，於轉錄完成時計算。
- **摘要**：模型每讀取 1,000 個 token 使用 ${n(rates.perKInput)} 額度、每輸出 1,000 個 token 使用 ${n(rates.perKOutput)} 額度，於摘要完成時計算。

處理失敗不使用額度；同一段錄音重新轉錄會再次計算。同時持有多個方案時，先使用最早到期的方案。費率如有調整，只適用於調整後才開始的工作，並會在本網站公告。

## 三、價格與付款

價格以新台幣計價並含稅。付款在綠界科技的頁面完成，可使用信用卡、ATM 轉帳或超商代碼，本網站不會取得您的卡號。綠界確認收款後，方案立即開始。

## 四、方案期間

方案自付款當日起算，至最後一日結束（台灣時間）。方案期間結束時，未使用的額度不保留、不累積到其他方案。方案不會自動續約，亦不得轉讓、兌換現金或用於本服務以外的用途。

## 五、解除契約與退款

方案屬於線上提供、且於付款後立即開始提供的服務。依《通訊交易解除權合理例外情事適用準則》，**您於付款前勾選同意本條款，即表示同意方案開始提供後不適用七日解除權（猶豫期）**。

即便如此，【例如：購買後【7】日內且尚未使用的方案，可申請全額退款；已開始使用的方案恕不退款】。請來信【Email】並附上訂單編號。退款將於【數字】個工作天內依原付款方式退回。

## 六、服務提供

我們會盡力維持服務穩定，但無法保證服務永不中斷。如因可歸責於我們的原因，服務中斷【超過【期間】】，【您提供的補償，例如：將當時進行中的方案延長相同天數】。

${zhData}其他細節請見【隱私權政策／連結】。錄音前請取得與會者的同意。

## 七、爭議處理

如有任何問題，請先來信【Email】與我們聯絡，也可撥打消費者服務專線 1950。本條款以中華民國法律為準據法，並以【法院】為第一審管轄法院。
`;
}
