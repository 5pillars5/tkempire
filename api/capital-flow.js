'use strict';
// Reads a separately approved static projection only. No collector or execution side effects.
const fs=require('node:fs'),path=require('node:path');
const C=require('../lib/capital-intelligence-core');
module.exports=(req,res)=>{
 res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
 if(req.method!=='GET'){res.setHeader('Allow','GET');return res.status(405).json({status:'method_not_allowed'});}
 const now=new Date().toISOString();
 // No approved publication in this branch. Fail closed until a verified publication contract exists.
 return res.status(200).json(C.project([],now));
};
