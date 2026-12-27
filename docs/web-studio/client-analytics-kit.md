# Web Studio client analytics kit

Every Web Studio client site gets the same tracking. The data lives in the client's own Google accounts, with TK Empire added as a user, so it stays theirs if they leave. No client names or IDs go in this public repo.

## 1. Google Analytics 4 (website visitors, call taps, form sends)
1. With the client, create a GA4 property in **their** Google account (Admin > Create > Property), with a Web data stream for their domain.
2. Copy the measurement ID (starts with `G-`).
3. Admin > Property access management > add the Web Studio Google address as **Analyst** (or Editor while setting up).
4. Add one line before `</body>` on the client site:
   ```html
   <script src="/assets/js/studio-analytics.js" data-ga4="G-XXXXXXXXXX" defer></script>
   ```
   Taps on any `tel:` link are counted as `call_tap`; contact form sends as `generate_lead`.
5. In GA4, mark `generate_lead` and `call_tap` as key events (Admin > Events).

## 2. Vercel Web Analytics (sites hosted on the Vercel Pro team)
1. Turn on Web Analytics for the client's Vercel project.
2. Add `data-vercel="on"` to the same script tag. Custom events (call taps, form sends) need the Pro plan.

## 3. Google Search Console (search terms, clicks, position)
1. Add the client's domain as a property, verified by DNS record at the domain registrar.
2. Settings > Users and permissions > add the client's Google address as Owner, and the Web Studio address as Full user.
3. Submit `sitemap.xml`.

## 4. Google Business Profile performance
Nothing to install. Once the owner adds the Web Studio address as a **Manager**, the profile's Performance page shows views, searches, calls, direction requests and website clicks, and can be downloaded each month.

## 5. Privacy note on the client site
Add a short note in the footer or a privacy page, for example:
> We use Google Analytics and Vercel Web Analytics to count visits, calls and form requests so we can improve this site. We don't sell your information. Browsers that send Global Privacy Control are not tracked.

The kit skips all tracking when the browser sends Global Privacy Control.
