import test from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';
import {publicReaderRequestAllowed,requestAllowed} from '../src/acquisition/request-policy.mjs';
const fixture=JSON.parse(await readFile(new URL('./fixtures/note-viewer-query.json',import.meta.url)));
const article='https://note.com/test/n/n1234abcd';const option={freshAnonymousContext:true};
const viewer={query:fixture.query,operationName:'ViewerQuery',variables:{},extensions:{persistedQuery:{version:1,sha256Hash:fixture.sha256}}};
const request=(url,body)=>({url,method:'POST',mainNavigation:false,body});
const allowed=r=>publicReaderRequestAllowed(r,article,[],option);
test('匿名の公開readerだけが空の準備POSTと確認済み参照クエリを通す',()=>{
 const auth=request('https://note.com/api/v3/graphql/auth',null),query=request('https://graphql.note.com/graphql',JSON.stringify(viewer));
 assert.equal(allowed(auth),true);assert.equal(allowed(query),true);
 assert.equal(allowed(request('https://graphql.note.com/graphql',JSON.stringify({...viewer,extensions:{clientLibrary:{name:'@apollo/client',version:'4.0.0'}}}))),true);
 assert.equal(requestAllowed(auth,article),false);assert.equal(publicReaderRequestAllowed(query,article),false);
 assert.equal(publicReaderRequestAllowed(query,'https://tips.jp/u/test/a/test',[],option),false);
});
test('購入・投稿・任意GraphQL・変数・別の永続クエリ・認証本文を許可しない',()=>{
 for(const doc of [{...viewer,query:'mutation ViewerQuery { buy }'}, {...viewer,query:fixture.query+'\nmutation Write { post }'},
  {...viewer,variables:{id:'other'}},{...viewer,operationName:'OtherQuery'},
  {...viewer,extensions:{persistedQuery:{version:1,sha256Hash:'a'.repeat(64)}}},{...viewer,extensions:{other:{}}}])
  assert.equal(allowed(request('https://graphql.note.com/graphql',JSON.stringify(doc))),false);
 for(const url of ['https://note.com/api/v3/notes','https://graphql.note.com/graphql?other=1','https://graphql.note.com:443/graphql','https://other.example/graphql'])
  assert.equal(allowed(request(url,JSON.stringify(viewer))),false);
 assert.equal(allowed(request('https://note.com/api/v3/graphql/auth','{}')),false);
 assert.equal(allowed({...request('https://note.com/api/v2/ccd',''),method:'PUT'}),false);
 assert.equal(allowed({...request('https://note.com/api/v3/graphql/auth',null),mainNavigation:true}),false);
});
