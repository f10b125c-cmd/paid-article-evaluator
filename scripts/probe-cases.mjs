export const probeCases = Object.freeze({
  brain: {
    site: 'brain',
    url: 'https://brain-market.com/u/kikuma_note/a/b1AzN0YjMgoTZsNWa0JXY',
    boundary: 'ここから先は',
    boundarySelector: '[class*="_purchase_info_header_"]',
  },
  note: {
    site: 'note',
    url: 'https://note.com/souchan1231/n/nb778e00d2f17',
    boundary: 'ここから先は',
    boundarySelector: '.o-paywall .m-paywallHeader__label',
  },
  tips: {
    site: 'tips',
    url: 'https://tips.jp/u/malsn/a/chatgpt-canva-sns',
    boundary: 'この続きを見るには記事の購入が必要です',
    boundarySelector: 'article .editer-content section.purchase h2',
  },
});
